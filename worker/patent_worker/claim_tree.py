"""Fee-aware Claim Tree generation, verbatim supplied-claim import, Claim
Freeze gate and immutable content-hashed Claim Revisions.

Code owns numbering, element spans, dependency validation, fee budgets and
grounding. A practitioner-supplied claim is preserved verbatim.
"""

from __future__ import annotations

from datetime import datetime, timezone
from hashlib import sha256
import json
import re
from typing import Any, Literal

from psycopg import Connection
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field

from .kg import (
    DisclosureKG, JsonObject, KgError, _iso, canonical_json, is_eligible_provenance,
    kg_from_document, set_tenant_context,
)

CLAIM_TREE_SCHEMA = "claim-tree-v1"
ClaimType = Literal["system", "method", "crm"]
TYPES: tuple[str, ...] = ("system", "method", "crm")
DEFAULT_JURISDICTIONS: tuple[str, ...] = ("IN", "US")
BUDGETS = {
    "IN": {"maxTotal": 10, "maxIndependent": None},
    "US": {"maxTotal": 20, "maxIndependent": 3},
}

_PREAMBLE_METHOD = re.compile(r"\b(method|process)\b", re.I)
_PREAMBLE_SYSTEM = re.compile(r"\b(system|apparatus|device|network|engine|platform)\b", re.I)
_PREAMBLE_CRM = re.compile(r"\b(computer[- ]readable|non[- ]transitory|storage medium|memory)\b", re.I)
_PARENT_RE = re.compile(
    r"\b(?:of|according to|as claimed in|as in|in)\s+claims?\s+"
    r"(\d+(?:\s*(?:,|or|and)\s*\d+)*)",
    re.I,
)
_STOPWORDS = frozenset({
    "the", "a", "an", "and", "or", "of", "for", "to", "with", "in", "by", "is",
    "are", "that", "which", "wherein", "comprising", "including", "said", "at",
    "least", "one", "from", "on", "as", "be", "configured", "based",
})
_PROHIBITED: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("business_method", re.compile(
        r"\b(financial transaction|business method|payment processing|billing|invoice|"
        r"tax|advertis\w*|market\w*|auction|trading|insurance|loan|credit score|"
        r"commercial transaction)\b", re.I)),
    ("mental_process", re.compile(
        r"\b(mental process|human thought|mental activity|by hand|in the mind)\b", re.I)),
    ("mathematical_relation", re.compile(
        r"\b(mathematical (?:formula|relation|equation)|pure math|abstract equation|"
        r"algorithm per se)\b", re.I)),
    ("abstract_idea", re.compile(
        r"\b(abstract idea|laws? of nature|natural phenomenon)\b", re.I)),
    ("signal_per_se", re.compile(r"\b(signal per se|propagating signal)\b", re.I)),
)

_DETECT_WIRE = re.compile(r"\b(api|wire|network|packet|response|protocol|http|endpoint|request|bus|data flow)\b", re.I)
_DETECT_UI = re.compile(r"\b(display|screen|interface|render\w*|button|dashboard|ui|user interface)\b", re.I)


class ClaimTreeError(ValueError):
    """Fixed-code claim tree validation error."""


class ClaimFreezeBlocked(ClaimTreeError):
    def __init__(self, findings: list[JsonObject]):
        self.findings = findings
        super().__init__("claim_freeze_blocked")


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", revalidate_instances="always",
                              hide_input_in_errors=True)


class ClaimElement(_Model):
    id: str = Field(pattern=r"^C[0-9]+\.E[0-9]+$")
    text: str = Field(min_length=1, max_length=2000)
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    kgNodeIds: list[str] = Field(default_factory=list, max_length=16)


class Claim(_Model):
    id: str = Field(pattern=r"^C[0-9]+$")
    number: int = Field(ge=1)
    type: ClaimType
    text: str = Field(min_length=1, max_length=4000)
    isIndependent: bool
    parentIds: list[str] = Field(default_factory=list, max_length=8)
    elements: list[ClaimElement] = Field(min_length=1, max_length=32)
    source: Literal["generated", "supplied"] = "generated"
    multipleDependent: bool = False


class ClaimTree(_Model):
    schemaVersion: Literal["claim-tree-v1"] = CLAIM_TREE_SCHEMA
    claims: list[Claim] = Field(default_factory=list, max_length=40)


def _dump(model: BaseModel) -> JsonObject:
    return model.model_dump(mode="json", exclude_none=True)


def _ensure_kg(kg: DisclosureKG | JsonObject) -> DisclosureKG:
    return kg if isinstance(kg, DisclosureKG) else DisclosureKG.model_validate(kg)


def _tokens(text: str) -> set[str]:
    return {
        word.rstrip("s") for word in re.findall(r"[a-z0-9]+", text.casefold())
        if word not in _STOPWORDS and len(word) > 1
    }


def _eligible_node_map(kg: DisclosureKG) -> dict[str, Any]:
    return {node.id: node for node in kg.eligible_nodes()}


def _findings() -> list[JsonObject]:
    return []


def _add(findings: list[JsonObject], *, rule_id: str, target_id: str, code: str,
         severity: str, message: str, **extra: Any) -> None:
    finding = {
        "ruleId": rule_id, "targetId": target_id, "code": code,
        "severity": severity, "message": message,
    }
    finding.update(extra)
    findings.append(finding)


def _claim_id(number: int) -> str:
    return f"C{number}"


def normalize_claim_tree(tree: ClaimTree | JsonObject) -> ClaimTree:
    return tree if isinstance(tree, ClaimTree) else ClaimTree.model_validate(tree)


def claim_tree_canonical(tree: ClaimTree | JsonObject) -> JsonObject:
    model = normalize_claim_tree(tree)
    document = _dump(model)
    document["claims"] = sorted(document.get("claims", []), key=lambda item: item["number"])
    return document


def claim_tree_hash(tree: ClaimTree | JsonObject) -> str:
    return sha256(canonical_json(claim_tree_canonical(tree)).encode("utf-8")).hexdigest()


def validate_claim_tree(
    tree: ClaimTree | JsonObject,
    kg: DisclosureKG | JsonObject,
    *,
    jurisdictions: tuple[str, ...] | list[str] = DEFAULT_JURISDICTIONS,
    fee_acknowledgment: JsonObject | None = None,
    allow_multiple_dependent: bool = False,
) -> JsonObject:
    model = normalize_claim_tree(tree)
    kg_model = _ensure_kg(kg)
    eligible = _eligible_node_map(kg_model)
    findings = _findings()
    claims_by_id = {claim.id: claim for claim in model.claims}
    seen_numbers: list[int] = []
    for claim in model.claims:
        seen_numbers.append(claim.number)
        if claim.id != _claim_id(claim.number):
            _add(findings, rule_id="CLAIM_NUMBERING", target_id=claim.id, code="CLAIM_ID_NUMBER_MISMATCH",
                 severity="hard_block", message="Claim id must match sequential claim number.")
        if claim.type not in TYPES:
            _add(findings, rule_id="CLAIM_TYPE", target_id=claim.id, code="CLAIM_TYPE_INVALID",
                 severity="hard_block", message="Claim type must be system, method, or crm.")
        if not claim.text.strip():
            _add(findings, rule_id="CLAIM_TEXT", target_id=claim.id, code="CLAIM_TEXT_EMPTY",
                 severity="hard_block", message="Claim text is required.")
        if claim.isIndependent != (len(claim.parentIds) == 0):
            _add(findings, rule_id="CLAIM_DEPENDENCY", target_id=claim.id, code="CLAIM_INDEPENDENCE_MISMATCH",
                 severity="hard_block", message="Independent flag must match parent links.")
        if len(claim.parentIds) > 1 and not allow_multiple_dependent:
            _add(findings, rule_id="CLAIM_DEPENDENCY", target_id=claim.id,
                 code="MULTIPLE_DEPENDENT_DISALLOWED", severity="hard_block",
                 message="Multiple-dependent claims are disallowed by default.")
        for parent_id in claim.parentIds:
            parent = claims_by_id.get(parent_id)
            if parent is None:
                _add(findings, rule_id="CLAIM_DEPENDENCY", target_id=claim.id,
                     code="CLAIM_PARENT_MISSING", severity="hard_block",
                     message="Parent claim does not exist.")
            elif parent.number >= claim.number or parent_id == claim.id:
                _add(findings, rule_id="CLAIM_DEPENDENCY", target_id=claim.id,
                     code="CLAIM_PARENT_NOT_EARLIER", severity="hard_block",
                     message="Parent claim must be an earlier, non-cyclic claim.")
        # Element spans and IDs.
        expected_elements = list(range(1, len(claim.elements) + 1))
        actual_elements = []
        previous_end = -1
        for element in claim.elements:
            match = re.match(rf"^C{claim.number}\.E(\d+)$", element.id)
            if not match:
                _add(findings, rule_id="ELEMENT_SPAN", target_id=element.id, code="ELEMENT_ID_INVALID",
                     severity="hard_block", message="Element id must use C<claim>.E<index>.")
            else:
                actual_elements.append(int(match.group(1)))
            if element.start < 0 or element.end > len(claim.text) or element.end <= element.start:
                _add(findings, rule_id="ELEMENT_SPAN", target_id=element.id, code="ELEMENT_SPAN_INVALID",
                     severity="hard_block", message="Element span is outside the claim text.")
            elif claim.text[element.start:element.end] != element.text:
                _add(findings, rule_id="ELEMENT_SPAN", target_id=element.id, code="ELEMENT_SPAN_MISMATCH",
                     severity="hard_block", message="Element text must equal the exact claim span.")
            if element.start < previous_end:
                _add(findings, rule_id="ELEMENT_SPAN", target_id=element.id, code="ELEMENT_SPAN_OVERLAP",
                     severity="hard_block", message="Element spans must be ordered and non-overlapping.")
            previous_end = max(previous_end, element.end)
            eligible_links = [node_id for node_id in element.kgNodeIds if node_id in eligible]
            if not eligible_links:
                _add(findings, rule_id="CLAIM_GROUNDING", target_id=element.id, code="GROUNDING_GAP",
                     severity="hard_block",
                     message="Each claim element requires at least one eligible KG evidence link.",
                     claimId=claim.id, elementId=element.id,
                     targetedGap={"claimId": claim.id, "elementId": element.id,
                                  "missing": "eligible_kg_evidence_link"})
            else:
                ineligible = [node_id for node_id in element.kgNodeIds if node_id not in eligible]
                if ineligible:
                    _add(findings, rule_id="CLAIM_GROUNDING", target_id=element.id,
                         code="INELIGIBLE_KG_LINK_IGNORED", severity="warning",
                         message="MODEL_HYPOTHESIS or unknown links never count as eligible evidence.",
                         ignoredLinks=sorted(ineligible))
        if actual_elements != expected_elements:
            _add(findings, rule_id="ELEMENT_SPAN", target_id=claim.id, code="ELEMENT_SEQUENCE_INVALID",
                 severity="hard_block", message="Element ids must be sequential C#.E1, E2, ...")
    if seen_numbers != list(range(1, len(seen_numbers) + 1)):
        _add(findings, rule_id="CLAIM_NUMBERING", target_id="claims", code="CLAIM_NUMBERING_NOT_SEQUENTIAL",
             severity="hard_block", message="Claims must be numbered sequentially starting at 1.")

    # Fee-aware budgets.
    acknowledged = bool(fee_acknowledgment and fee_acknowledgment.get("acknowledged") is True)
    total = len(model.claims)
    independent = sum(1 for claim in model.claims if claim.isIndependent)
    for jurisdiction in jurisdictions:
        if jurisdiction not in BUDGETS:
            continue
        budget = BUDGETS[jurisdiction]
        exceeded: list[tuple[str, str]] = []
        if jurisdiction == "IN" and total > int(budget["maxTotal"]):
            exceeded.append(("INDIA_TOTAL_CLAIMS_EXCEEDED",
                             f"India total claim count {total} exceeds {budget['maxTotal']}."))
        if jurisdiction == "US":
            if budget["maxIndependent"] is not None and independent > int(budget["maxIndependent"]):
                exceeded.append(("US_INDEPENDENT_CLAIMS_EXCEEDED",
                                 f"US independent claim count {independent} exceeds {budget['maxIndependent']}."))
            if total > int(budget["maxTotal"]):
                exceeded.append(("US_TOTAL_CLAIMS_EXCEEDED",
                                 f"US total claim count {total} exceeds {budget['maxTotal']}."))
        for code, message in exceeded:
            _add(
                findings, rule_id="FEE_BUDGET", target_id=jurisdiction, code=code,
                severity="warning" if acknowledged else "hard_block",
                message=message + (" Explicit fee acknowledgment recorded." if acknowledged else " Explicit fee acknowledgment is required."),
                acknowledged=acknowledged, jurisdiction=jurisdiction,
            )
    families = sorted({claim.type for claim in model.claims})
    if len(families) > 1:
        _add(findings, rule_id="RESTRICTION_RISK", target_id="tree",
             code="RESTRICTION_RISK_MULTIPLE_FAMILIES", severity="warning",
             message="Claims span multiple families and may attract a restriction requirement.",
             families=families)
    hard_blocks = [item for item in findings if item["severity"] == "hard_block"]
    gaps = [item["targetedGap"] for item in findings if item.get("targetedGap")]
    return {
        "passed": len(hard_blocks) == 0,
        "findings": findings,
        "hardBlocks": hard_blocks,
        "warnings": [item for item in findings if item["severity"] == "warning"],
        "gaps": gaps,
        "summary": {
            "totalClaims": total, "independentClaims": independent,
            "dependentClaims": total - independent, "families": families,
            "feeAcknowledged": acknowledged,
        },
    }


def _detect_claim_type(text: str) -> str | None:
    if _PREAMBLE_CRM.search(text):
        return "crm"
    if _PREAMBLE_METHOD.search(text):
        return "method"
    if _PREAMBLE_SYSTEM.search(text):
        return "system"
    return None


def _extract_parent_numbers(text: str) -> list[int]:
    match = _PARENT_RE.search(text)
    if not match:
        return []
    numbers: list[int] = []
    for value in re.findall(r"\d+", match.group(1)):
        number = int(value)
        if number not in numbers:
            numbers.append(number)
    return numbers


def _split_elements(text: str) -> list[tuple[int, int, str]]:
    segments: list[tuple[int, int]] = []
    cursor = 0
    for match in re.finditer(r";|\n", text):
        segments.append((cursor, match.start()))
        cursor = match.end()
    segments.append((cursor, len(text)))
    result: list[tuple[int, int, str]] = []
    for raw_start, raw_end in segments:
        segment = text[raw_start:raw_end]
        if not segment.strip():
            continue
        lead = len(segment) - len(segment.lstrip())
        trail = len(segment) - len(segment.rstrip())
        start = raw_start + lead
        end = raw_end - trail
        if end > start:
            result.append((start, end, text[start:end]))
    if not result and text.strip():
        lead = len(text) - len(text.lstrip())
        trail = len(text) - len(text.rstrip())
        result.append((lead, len(text) - trail, text[lead:len(text) - trail]))
    return result


def _link_element(element_text: str, eligible_nodes: dict[str, Any]) -> list[str]:
    tokens = _tokens(element_text)
    if not tokens:
        return []
    scored: list[tuple[int, str]] = []
    for node_id, node in sorted(eligible_nodes.items()):
        node_tokens = _tokens(f"{node.label} {node.description}")
        score = len(tokens & node_tokens)
        if score > 0:
            scored.append((score, node_id))
    if not scored:
        return []
    best = max(score for score, _ in scored)
    return [node_id for score, node_id in scored if score == best][:3]


def parse_supplied_claims(
    supplied: JsonObject | list[Any],
    kg: DisclosureKG | JsonObject,
    *,
    fee_acknowledgment: JsonObject | None = None,
    jurisdictions: tuple[str, ...] | list[str] = DEFAULT_JURISDICTIONS,
) -> JsonObject:
    """Import supplied claims verbatim and deterministically extract elements/deps."""
    kg_model = _ensure_kg(kg)
    eligible = _eligible_node_map(kg_model)
    if isinstance(supplied, dict):
        raw_claims = supplied.get("claims", [])
    elif isinstance(supplied, list):
        raw_claims = supplied
    else:
        raise ClaimTreeError("supplied_claims_invalid")
    if not isinstance(raw_claims, list) or not raw_claims:
        raise ClaimTreeError("supplied_claims_required")
    claims: list[JsonObject] = []
    number_map: dict[int, str] = {}
    for index, raw in enumerate(raw_claims, 1):
        if isinstance(raw, str):
            item: JsonObject = {"text": raw}
        elif isinstance(raw, dict):
            item = raw
        else:
            raise ClaimTreeError("supplied_claim_invalid")
        text = item.get("text")
        if not isinstance(text, str) or not text.strip():
            raise ClaimTreeError("supplied_claim_text_required")
        number = item.get("number", index)
        if not isinstance(number, int) or isinstance(number, bool) or number < 1:
            raise ClaimTreeError("supplied_claim_number_invalid")
        claims.append({"number": number, "text": text, "raw": item})
        number_map[number] = _claim_id(number)
    built: list[JsonObject] = []
    # Build parents after all numbers are known; detect type with inheritance.
    resolved_types: dict[int, str] = {}
    ordered = sorted(claims, key=lambda entry: entry["number"])
    for entry in ordered:
        number = int(entry["number"])
        text = str(entry["text"])
        raw = entry["raw"]
        parent_numbers = _extract_parent_numbers(text)
        if not parent_numbers and isinstance(raw.get("parentNumbers"), list):
            parent_numbers = [int(value) for value in raw["parentNumbers"]]
        parent_ids = [number_map.get(parent_number, f"C{parent_number}") for parent_number in parent_numbers]
        if isinstance(raw.get("parentIds"), list):
            parent_ids = [str(value) for value in raw["parentIds"]]
        supplied_type = raw.get("type")
        detected = supplied_type if supplied_type in TYPES else _detect_claim_type(text)
        if detected is None and parent_ids:
            parent_number = next((n for n in sorted(resolved_types, reverse=True)
                                  if number_map.get(n) in parent_ids), None)
            detected = resolved_types.get(parent_number) if parent_number is not None else None
        if detected is None:
            detected = "method"
        resolved_types[number] = detected
        spans = _split_elements(text)
        if not spans:
            raise ClaimTreeError("supplied_claim_no_elements")
        supplied_elements = raw.get("elements") if isinstance(raw.get("elements"), list) else None
        claim_node_ids = raw.get("kgNodeIds") if isinstance(raw.get("kgNodeIds"), list) else None
        elements: list[JsonObject] = []
        for element_index, (start, end, element_text) in enumerate(spans, 1):
            provided: list[str] | None = None
            if supplied_elements and element_index - 1 < len(supplied_elements):
                candidate = supplied_elements[element_index - 1]
                if isinstance(candidate, dict) and isinstance(candidate.get("kgNodeIds"), list):
                    provided = [str(value) for value in candidate["kgNodeIds"]]
            if provided is None and claim_node_ids is not None:
                provided = [str(value) for value in claim_node_ids]
            links = provided if provided is not None else _link_element(element_text, eligible)
            elements.append({
                "id": f"C{number}.E{element_index}",
                "text": element_text,
                "start": start,
                "end": end,
                "kgNodeIds": links,
            })
        built.append({
            "id": _claim_id(number), "number": number, "type": detected, "text": text,
            "isIndependent": len(parent_ids) == 0, "parentIds": parent_ids,
            "elements": elements, "source": "supplied",
            "multipleDependent": len(parent_ids) > 1,
        })
    tree = ClaimTree.model_validate({"schemaVersion": CLAIM_TREE_SCHEMA, "claims": built})
    validation = validate_claim_tree(
        tree, kg_model, jurisdictions=jurisdictions, fee_acknowledgment=fee_acknowledgment,
    )
    verbatim = all(
        tree.claims[i].text == str(ordered[i]["text"])
        for i in range(len(tree.claims))
    )
    return {
        "tree": claim_tree_canonical(tree),
        "claims": [claim.model_dump(mode="json") for claim in tree.claims],
        "verbatimPreserved": verbatim,
        **validation,
        "hash": claim_tree_hash(tree),
    }


def _make_claim(number: int, claim_type: ClaimType, kind: str, nodes: list[Any],
                parent: JsonObject | None = None) -> JsonObject:
    if kind == "independent":
        prefix = "A method comprising: " if claim_type == "method" else "A system comprising: "
        spans: list[JsonObject] = []
        cursor = len(prefix)
        element_texts: list[str] = []
        for index, node in enumerate(nodes, 1):
            element_text = node.description.strip().rstrip(".")
            if not element_text:
                element_text = node.label
            if index > 1:
                prefix_part = "; "
                cursor += len(prefix_part)
            else:
                prefix_part = ""
            span_start = cursor
            span_end = span_start + len(element_text)
            cursor = span_end
            element_texts.append(element_text)
            spans.append({
                "id": f"C{number}.E{index}", "text": element_text,
                "start": span_start, "end": span_end,
                "kgNodeIds": [node.id],
            })
        text = prefix + "; ".join(element_texts) + "."
        return {
            "id": _claim_id(number), "number": number, "type": claim_type,
            "text": text, "isIndependent": True, "parentIds": [],
            "elements": spans, "source": "generated", "multipleDependent": False,
        }
    assert parent is not None
    node = nodes[0]
    element_text = node.description.strip().rstrip(".")
    if not element_text:
        element_text = node.label
    parent_type = parent["type"]
    parent_phrase = parent_type if parent_type in ("method", "system") else "method"
    prefix = f"The {parent_phrase} of claim {parent['number']}, wherein "
    text = prefix + element_text + "."
    start = len(prefix)
    return {
        "id": _claim_id(number), "number": number, "type": parent_type,
        "text": text, "isIndependent": False, "parentIds": [parent["id"]],
        "elements": [{
            "id": f"C{number}.E1", "text": element_text,
            "start": start, "end": start + len(element_text),
            "kgNodeIds": [node.id],
        }],
        "source": "generated", "multipleDependent": False,
    }


def generate_claim_tree(
    kg: DisclosureKG | JsonObject,
    *,
    jurisdictions: tuple[str, ...] | list[str] = DEFAULT_JURISDICTIONS,
    fee_acknowledgment: JsonObject | None = None,
    max_claims: int | None = None,
) -> JsonObject:
    """Deterministic candidate Claim Tree from Eligible Evidence only."""
    kg_model = _ensure_kg(kg)
    findings: list[JsonObject] = []
    state = kg_model.export_state()
    if state["eligibleLinkCount"] == 0:
        _add(findings, rule_id="CLAIM_GENERATION", target_id="tree", code="NO_ELIGIBLE_EVIDENCE",
             severity="hard_block", message="Cannot generate claims without Eligible Evidence.")
        return {
            "tree": {"schemaVersion": CLAIM_TREE_SCHEMA, "claims": []},
            "claims": [], "passed": False, "findings": findings, "hardBlocks": findings,
            "warnings": [], "gaps": [], "hash": claim_tree_hash({"schemaVersion": CLAIM_TREE_SCHEMA, "claims": []}),
        }
    eligible_nodes = sorted(kg_model.eligible_nodes(), key=lambda node: node.id)
    steps = [node for node in eligible_nodes if node.type == "STEP"][:6]
    components = [node for node in eligible_nodes if node.type == "COMPONENT"][:6]
    if not steps:
        steps = [node for node in eligible_nodes if node.type in ("DATA_FLOW", "COMPONENT", "EMBODIMENT")][:6]
    if not components:
        components = [node for node in eligible_nodes if node.type in ("COMPONENT", "DATA_FLOW", "OBSERVABLE_ARTIFACT")][:6]
    claims: list[JsonObject] = []
    used_ids: set[str] = set()
    if steps:
        claims.append(_make_claim(1, "method", "independent", steps))
        used_ids.update(node.id for node in steps)
    if components:
        number = len(claims) + 1
        claims.append(_make_claim(number, "system", "independent", components))
        used_ids.update(node.id for node in components)
    if not claims:
        # Fall back to any eligible node (still Eligible Evidence).
        first = eligible_nodes[0]
        claims.append(_make_claim(1, "method", "independent", [first]))
        used_ids.add(first.id)
    caps = [int(BUDGETS[j]["maxTotal"]) for j in jurisdictions if j in BUDGETS]
    total_cap = min(caps) if caps else 10
    if max_claims is not None:
        total_cap = min(total_cap, max_claims)
    dependent_nodes = sorted(
        [node for node in eligible_nodes if node.id not in used_ids],
        key=lambda node: node.id,
    )
    for node in dependent_nodes:
        if len(claims) >= total_cap:
            break
        parent = claims[0]
        if node.type in ("OBSERVABLE_ARTIFACT", "EMBODIMENT", "TERM") and len(claims) > 1:
            parent = next((claim for claim in claims if claim["isIndependent"] and claim["type"] == "system"), claims[0])
        elif node.type in ("PARAMETER", "ALTERNATIVE", "TECHNICAL_EFFECT", "STEP", "DATA_FLOW"):
            parent = next((claim for claim in claims if claim["isIndependent"] and claim["type"] == "method"), claims[0])
        number = len(claims) + 1
        claims.append(_make_claim(number, parent["type"], "dependent", [node], parent))
    tree = ClaimTree.model_validate({"schemaVersion": CLAIM_TREE_SCHEMA, "claims": claims})
    validation = validate_claim_tree(
        tree, kg_model, jurisdictions=jurisdictions, fee_acknowledgment=fee_acknowledgment,
    )
    return {
        "tree": claim_tree_canonical(tree),
        "claims": [claim.model_dump(mode="json") for claim in tree.claims],
        **validation,
        "hash": claim_tree_hash(tree),
    }


def find_prohibited_categories(tree: ClaimTree | JsonObject) -> list[JsonObject]:
    model = normalize_claim_tree(tree)
    findings: list[JsonObject] = []
    for claim in model.claims:
        for category, pattern in _PROHIBITED:
            match = pattern.search(claim.text)
            if match:
                _add(findings, rule_id="PROHIBITED_CATEGORY", target_id=claim.id,
                     code=f"PROHIBITED_{category.upper()}", severity="hard_block",
                     message=f"Claim contains a prohibited {category.replace('_', ' ')} limitation.",
                     matched=match.group(0))
    return findings


def detectability_tag(text: str) -> str:
    wire = bool(_DETECT_WIRE.search(text))
    ui = bool(_DETECT_UI.search(text))
    if wire and ui:
        return "mixed"
    if wire:
        return "wire_api_observable"
    if ui:
        return "client_ui_binary"
    return "server_blackbox"


def evaluate_detectability(
    tree: ClaimTree | JsonObject,
    *,
    kg: DisclosureKG | JsonObject | None = None,
    provided: JsonObject | None = None,
) -> JsonObject:
    model = normalize_claim_tree(tree)
    independent = [claim for claim in model.claims if claim.isIndependent]
    if provided and isinstance(provided.get("claims"), list):
        entries = provided["claims"]
    else:
        kg_text = ""
        if kg is not None:
            kg_model = _ensure_kg(kg)
            kg_text = " ".join(f"{node.label} {node.description}" for node in kg_model.eligible_nodes())
        entries = []
        for claim in independent:
            tag = detectability_tag(claim.text)
            score = 0.80 if tag != "server_blackbox" else 0.40
            if tag == "server_blackbox" and kg_text:
                combined = detectability_tag(f"{claim.text} {kg_text}")
                if combined != "server_blackbox":
                    tag = combined
                    score = 0.80
                elif re.search(r"\b(output|report|artifact|measure|observ|result|trace)\b", kg_text, re.I):
                    tag = "wire_api_observable"
                    score = 0.72
            entries.append({"claimId": claim.id, "score": score, "tag": tag})
    best_non_blackbox: float | None = None
    per_claim: list[JsonObject] = []
    for entry in entries:
        score = float(entry.get("score", 0.0))
        tag = str(entry.get("tag", "server_blackbox"))
        per_claim.append({"claimId": entry.get("claimId"), "score": score, "tag": tag})
        if tag != "server_blackbox":
            best_non_blackbox = score if best_non_blackbox is None else max(best_non_blackbox, score)
    every_independent_ok = all(item["score"] >= 0.50 for item in per_claim) if per_claim else False
    if not per_claim or best_non_blackbox is None or not every_independent_ok:
        if per_claim and any(item["score"] < 0.50 for item in per_claim):
            band = "hard"
        elif best_non_blackbox is not None and best_non_blackbox < 0.50:
            band = "hard"
        else:
            band = "hard"
    elif best_non_blackbox >= 0.70:
        band = "pass"
    else:
        band = "soft"
    return {
        "axis": "detectability", "band": band,
        "bestNonBlackboxScore": best_non_blackbox,
        "claims": per_claim,
        "everyIndependentAtLeast050": every_independent_ok,
        "requiresWaiverTier": "detectability_soft" if band == "soft" else None,
    }


def evaluate_divided_infringement(provided: JsonObject | None = None) -> JsonObject:
    data = provided or {}
    single_actor_clean = data.get("singleActorClean", True)
    divided_actors_count = int(data.get("dividedActorsCount", 1))
    attribution = data.get("akamaiAttribution")
    attribution_ok = False
    if isinstance(attribution, dict):
        theory = attribution.get("theory")
        basis = attribution.get("specificationBasis")
        confirmed = attribution.get("judgeConfirmed") is True
        attribution_ok = theory in ("direction_control", "joint_enterprise") and bool(
            isinstance(basis, str) and basis.strip()
        ) and confirmed
    if single_actor_clean is not True:
        return {"axis": "divided_infringement", "band": "hard", "reason": "single_actor_clean_false",
                "singleActorClean": False, "dividedActorsCount": divided_actors_count,
                "akamaiAttributionAccepted": False}
    if divided_actors_count > 1 and not attribution_ok:
        return {"axis": "divided_infringement", "band": "hard", "reason": "divided_actors_without_akamai_basis",
                "singleActorClean": True, "dividedActorsCount": divided_actors_count,
                "akamaiAttributionAccepted": False}
    return {"axis": "divided_infringement", "band": "pass", "reason": "single_actor_clean",
            "singleActorClean": True, "dividedActorsCount": divided_actors_count,
            "akamaiAttributionAccepted": attribution_ok}


def claim_freeze_gate(
    tree: ClaimTree | JsonObject,
    kg: DisclosureKG | JsonObject,
    *,
    gate_checks: JsonObject | None = None,
    fee_acknowledgment: JsonObject | None = None,
    jurisdictions: tuple[str, ...] | list[str] = DEFAULT_JURISDICTIONS,
    waiver: JsonObject | None = None,
) -> JsonObject:
    model = normalize_claim_tree(tree)
    kg_model = _ensure_kg(kg)
    findings = _findings()
    validation = validate_claim_tree(
        model, kg_model, jurisdictions=jurisdictions, fee_acknowledgment=fee_acknowledgment,
    )
    findings.extend(validation["findings"])
    findings.extend(find_prohibited_categories(model))
    checks = gate_checks or {}
    detectability = evaluate_detectability(model, kg=kg_model, provided=checks.get("detectability"))
    divided = evaluate_divided_infringement(checks.get("dividedInfringement"))
    waived_tiers: list[JsonObject] = []
    if detectability["band"] == "hard":
        _add(findings, rule_id="DETECTABILITY", target_id="tree", code="DETECTABILITY_HARD_BLOCK",
             severity="hard_block", message="Detectability is below the hard-block threshold.",
             score=detectability["bestNonBlackboxScore"])
    elif detectability["band"] == "soft":
        waiver_ok = bool(
            waiver and waiver.get("tier") == "detectability_soft"
            and waiver.get("axis", "detectability") == "detectability"
            and waiver_reason_present(waiver)
        )
        if waiver_ok:
            waived_tiers.append(waiver)
            _add(findings, rule_id="DETECTABILITY", target_id="tree", code="DETECTABILITY_SOFT_TIER_WAIVED",
                 severity="warning", message="Detectability soft tier waived under audited authority.",
                 waiverId=waiver.get("waiverId") or waiver.get("id"))
        else:
            _add(findings, rule_id="DETECTABILITY", target_id="tree", code="DETECTABILITY_SOFT_TIER",
                 severity="hard_block",
                 message="Detectability is in the soft tier and requires revision or an audited soft-tier waiver.",
                 score=detectability["bestNonBlackboxScore"])
    if divided["band"] == "hard":
        _add(findings, rule_id="DIVIDED_INFRINGEMENT", target_id="tree",
             code="DIVIDED_INFRINGEMENT_HARD_BLOCK", severity="hard_block",
             message="Divided infringement requires single-actor clean or confirmed Akamai attribution with factual basis.",
             reason=divided.get("reason"))
    advisories: list[str] = []
    if not any(node.type == "TECHNICAL_EFFECT" for node in kg_model.eligible_nodes()):
        advisories.append("ELIGIBILITY_ADVISORY: no eligible TECHNICAL_EFFECT node grounds a technical effect.")
    if any(re.search(r"\b(configured to|adapted to|means for|operative to)\b", claim.text, re.I)
           for claim in model.claims if claim.isIndependent):
        advisories.append("ENABLEMENT_ADVISORY: independent claim includes functional language requiring spec mechanism support.")
    hard_blocks = [item for item in findings if item["severity"] == "hard_block"]
    passed = len(hard_blocks) == 0
    return {
        "passed": passed,
        "findings": findings,
        "hardBlocks": hard_blocks,
        "warnings": [item for item in findings if item["severity"] == "warning"],
        "advisories": advisories,
        "waivedTiers": waived_tiers,
        "checks": {
            "structure": validation["passed"],
            "grounding": not any(item["code"] == "GROUNDING_GAP" for item in findings),
            "prohibited": not any(item["ruleId"] == "PROHIBITED_CATEGORY" for item in findings),
            "detectability": detectability,
            "dividedInfringement": divided,
        },
        "validation": validation,
        "treeHash": claim_tree_hash(model),
    }


def waiver_reason_present(waiver: JsonObject) -> bool:
    # Pure gate accepts either a persisted waiver id or a reasoned request; the
    # Postgres authority RPC enforces who may create the persisted waiver.
    if isinstance(waiver.get("waiverId"), str) and waiver["waiverId"].strip():
        return True
    reason = waiver.get("reason")
    return isinstance(reason, str) and 1 <= len(reason.strip()) <= 1000


def impacted_slots(
    previous_tree: ClaimTree | JsonObject | None,
    next_tree: ClaimTree | JsonObject,
    slots: list[JsonObject] | None = None,
) -> JsonObject:
    previous = normalize_claim_tree(previous_tree) if previous_tree is not None else ClaimTree(claims=[])
    following = normalize_claim_tree(next_tree)
    prev_elements = {
        element.id: (claim.id, element.text, tuple(sorted(element.kgNodeIds)))
        for claim in previous.claims for element in claim.elements
    }
    next_elements = {
        element.id: (claim.id, element.text, tuple(sorted(element.kgNodeIds)))
        for claim in following.claims for element in claim.elements
    }
    changed_elements = {
        element_id for element_id in set(prev_elements) | set(next_elements)
        if prev_elements.get(element_id) != next_elements.get(element_id)
    }
    impacts: list[JsonObject] = []
    for slot in slots or []:
        slot_id = str(slot.get("slotId", slot.get("slot_id", "")))
        element_ids = list(slot.get("claimElementIds", []))
        claim_ids = list(slot.get("claimIds", []))
        referenced_elements = set(element_ids)
        for claim_id in claim_ids:
            referenced_elements.update(
                element.id for element in following.claims if claim.id == claim_id for element in claim.elements
            )
            referenced_elements.update(
                element.id for element in previous.claims if claim.id == claim_id for element in claim.elements
            )
        impacted = bool(referenced_elements & changed_elements)
        if impacted:
            reason = "CLAIM_BINDING_CHANGED"
        elif changed_elements and not referenced_elements:
            reason = "UNAFFECTED"
        else:
            reason = "UNAFFECTED"
        impacts.append({"slotId": slot_id, "impacted": impacted, "reason": reason})
    return {
        "changedElementIds": sorted(changed_elements),
        "impacts": impacts,
        "impactedSlots": sorted(item["slotId"] for item in impacts if item["impacted"]),
        "retainedSlots": sorted(item["slotId"] for item in impacts if not item["impacted"]),
    }


# ---------------------------------------------------------------------------
# DB persistence helpers.
# ---------------------------------------------------------------------------
def _q(conn: Connection[Any], query: str, params: tuple[Any, ...] = ()) -> list[JsonObject]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(query, params)
        return list(cur.fetchall()) if cur.description else []


def _one(conn: Connection[Any], query: str, params: tuple[Any, ...] = ()) -> JsonObject | None:
    rows = _q(conn, query, params)
    return rows[0] if rows else None


def _insert_claim_revision(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, tree: ClaimTree | JsonObject,
    revision_number: int, parent_revision_id: str | None, status: str,
    is_frozen: bool, actor_user_id: str, iso_now: str,
    fee_acknowledgment: JsonObject | None, freeze_report: JsonObject | None,
    eligible_ids: set[str] | None = None,
) -> JsonObject:
    model = normalize_claim_tree(tree)
    document = claim_tree_canonical(model)
    canonical = canonical_json(document)
    content_hash = sha256(canonical.encode("utf-8")).hexdigest()
    row = _one(
        conn,
        """INSERT INTO patent.claim_revisions
             (tenant_id, matter_id, revision_number, parent_revision_id, claim_tree,
              canonical_json, content_hash, status, is_frozen, frozen_by_user_id, frozen_at,
              fee_acknowledgment, freeze_report, created_by_user_id, created_at, updated_at)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
           RETURNING revision_id, revision_number, content_hash, status, is_frozen""",
        (tenant_id, matter_id, revision_number, parent_revision_id, Jsonb(document), canonical,
         content_hash, status, is_frozen,
         actor_user_id if is_frozen else None, iso_now if is_frozen else None,
         Jsonb(fee_acknowledgment) if fee_acknowledgment else None,
         Jsonb(freeze_report) if freeze_report else None,
         actor_user_id, iso_now, iso_now),
    )
    assert row is not None
    for claim in model.claims:
        for element in claim.elements:
            conn.execute(
                """INSERT INTO patent.claim_elements
                     (tenant_id, matter_id, revision_id, element_id, claim_id, text,
                      start_offset, end_offset, kg_node_ids, eligible_link_count, created_at)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                (tenant_id, matter_id, row["revision_id"], element.id, claim.id,
                 element.text, element.start, element.end, list(element.kgNodeIds),
                 len([node_id for node_id in element.kgNodeIds
                      if (eligible_ids is None and node_id.startswith("KG.N")) or
                         (eligible_ids is not None and node_id in eligible_ids)]),
                 iso_now),
            )
    return row


def persist_claim_draft(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, tree: ClaimTree | JsonObject,
    actor_user_id: str, now: datetime | str, parent_revision_id: str | None = None,
    fee_acknowledgment: JsonObject | None = None,
) -> JsonObject:
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        latest = _one(
            conn,
            "SELECT COALESCE(MAX(revision_number), 0) AS latest FROM patent.claim_revisions WHERE tenant_id=%s AND matter_id=%s",
            (tenant_id, matter_id),
        )
        kg_row = _one(
            conn,
            "SELECT document FROM patent.kg_revisions WHERE tenant_id=%s AND matter_id=%s ORDER BY created_seq DESC LIMIT 1",
            (tenant_id, matter_id),
        )
        eligible_ids = kg_from_document(kg_row["document"]).eligible_node_ids() if kg_row else None
        row = _insert_claim_revision(
            conn, tenant_id=tenant_id, matter_id=matter_id, tree=tree,
            revision_number=int(latest["latest"]) + 1, parent_revision_id=parent_revision_id,
            status="draft", is_frozen=False, actor_user_id=actor_user_id, iso_now=iso_now,
            fee_acknowledgment=fee_acknowledgment, freeze_report=None,
            eligible_ids=eligible_ids,
        )
        return {"revisionId": str(row["revision_id"]), "revisionNumber": row["revision_number"],
                "contentHash": row["content_hash"], "status": row["status"],
                "hash": row["content_hash"]}


def freeze_claim_revision_db(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, tree: ClaimTree | JsonObject,
    kg: DisclosureKG | JsonObject, actor_user_id: str, now: datetime | str,
    gate_checks: JsonObject | None = None, fee_acknowledgment: JsonObject | None = None,
    jurisdictions: tuple[str, ...] | list[str] = DEFAULT_JURISDICTIONS,
    waiver_request: JsonObject | None = None, parent_revision_id: str | None = None,
    require_human_confirmation: bool = True,
) -> JsonObject:
    if require_human_confirmation is not True:
        raise ClaimTreeError("human_freeze_confirmation_required")
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        waiver: JsonObject | None = None
        # If a soft-tier waiver is needed and requested, authorize it through the
        # existing Postgres Verified Practitioner / Mode A authority RPC first.
        preliminary = claim_freeze_gate(
            tree, kg, gate_checks=gate_checks, fee_acknowledgment=fee_acknowledgment,
            jurisdictions=jurisdictions, waiver=None,
        )
        if not preliminary["passed"] and waiver_request:
            detect = preliminary["checks"]["detectability"]
            if detect["band"] == "soft":
                axis = "detectability"
                tier = "detectability_soft"
                jurisdiction = str(waiver_request.get("jurisdiction", "US"))
                waiver_row = _one(
                    conn,
                    """SELECT waiver_id, mode, verified_practitioner, authority_action_id
                         FROM patent.record_soft_tier_waiver(NULL, %s, %s, %s, %s, %s, %s, %s)""",
                    (matter_id, axis, tier,
                     jurisdiction, str(waiver_request.get("reason", "")),
                     Jsonb(waiver_request.get("details", {})), iso_now),
                )
                assert waiver_row is not None
                waiver = {
                    "waiverId": waiver_row["waiver_id"], "tier": tier, "axis": axis,
                    "reason": str(waiver_request.get("reason", "")),
                    "mode": waiver_row["mode"],
                    "verifiedPractitioner": waiver_row["verified_practitioner"],
                }
        report = claim_freeze_gate(
            tree, kg, gate_checks=gate_checks, fee_acknowledgment=fee_acknowledgment,
            jurisdictions=jurisdictions, waiver=waiver,
        )
        if not report["passed"]:
            raise ClaimFreezeBlocked(report["findings"])
        latest = _one(
            conn,
            "SELECT COALESCE(MAX(revision_number), 0) AS latest FROM patent.claim_revisions WHERE tenant_id=%s AND matter_id=%s",
            (tenant_id, matter_id),
        )
        row = _insert_claim_revision(
            conn, tenant_id=tenant_id, matter_id=matter_id, tree=tree,
            revision_number=int(latest["latest"]) + 1, parent_revision_id=parent_revision_id,
            status="frozen", is_frozen=True, actor_user_id=actor_user_id, iso_now=iso_now,
            fee_acknowledgment=fee_acknowledgment, freeze_report=report,
            eligible_ids=_ensure_kg(kg).eligible_node_ids(),
        )
        conn.execute(
            """INSERT INTO patent.claim_freeze_events
                 (tenant_id, matter_id, revision_id, frozen_by_user_id, content_hash, freeze_report, created_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s)""",
            (tenant_id, matter_id, row["revision_id"], actor_user_id, row["content_hash"],
             Jsonb(report), iso_now),
        )
        if parent_revision_id is not None:
            parent = _one(conn, "SELECT claim_tree FROM patent.claim_revisions WHERE revision_id=%s", (parent_revision_id,))
            slot_rows = _q(
                conn,
                "SELECT slot_id, content FROM patent.spec_slots WHERE tenant_id=%s AND matter_id=%s ORDER BY slot_id",
                (tenant_id, matter_id),
            )
            slots = []
            for slot in slot_rows:
                content = slot["content"] or {}
                slots.append({
                    "slotId": slot["slot_id"],
                    "claimElementIds": content.get("claimElementIds", []),
                    "claimIds": content.get("claimIds", []),
                })
            impact = impacted_slots(parent["claim_tree"] if parent else None, tree, slots)
            for item in impact["impacts"]:
                conn.execute(
                    """INSERT INTO patent.claim_revision_impacts
                         (tenant_id, matter_id, from_revision_id, to_revision_id, slot_id,
                          impacted, reason, created_at)
                       VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
                    (tenant_id, matter_id, parent_revision_id, row["revision_id"],
                     item["slotId"], item["impacted"], item["reason"], iso_now),
                )
                if item["impacted"]:
                    conn.execute(
                        "UPDATE patent.spec_slots SET status='needs_redraft', updated_at=%s WHERE tenant_id=%s AND matter_id=%s AND slot_id=%s AND status IN ('drafted','accepted')",
                        (iso_now, tenant_id, matter_id, item["slotId"]),
                    )
        return {
            "revisionId": str(row["revision_id"]), "revisionNumber": row["revision_number"],
            "contentHash": row["content_hash"], "status": row["status"], "isFrozen": True,
            "freezeReport": report, "waiver": waiver,
        }


def edit_frozen_claim_revision_db(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, base_revision_id: str,
    new_tree: ClaimTree | JsonObject, actor_user_id: str, now: datetime | str,
    fee_acknowledgment: JsonObject | None = None,
) -> JsonObject:
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        base = _one(
            conn,
            "SELECT revision_id, claim_tree, is_frozen, status FROM patent.claim_revisions WHERE revision_id=%s",
            (base_revision_id,),
        )
        if base is None:
            raise ClaimTreeError("claim_revision_not_found")
        if not base["is_frozen"]:
            raise ClaimTreeError("base_revision_not_frozen")
        latest = _one(
            conn,
            "SELECT COALESCE(MAX(revision_number), 0) AS latest FROM patent.claim_revisions WHERE tenant_id=%s AND matter_id=%s",
            (tenant_id, matter_id),
        )
        kg_row = _one(
            conn,
            "SELECT document FROM patent.kg_revisions WHERE tenant_id=%s AND matter_id=%s ORDER BY created_seq DESC LIMIT 1",
            (tenant_id, matter_id),
        )
        eligible_ids = kg_from_document(kg_row["document"]).eligible_node_ids() if kg_row else None
        row = _insert_claim_revision(
            conn, tenant_id=tenant_id, matter_id=matter_id, tree=new_tree,
            revision_number=int(latest["latest"]) + 1, parent_revision_id=base_revision_id,
            status="draft", is_frozen=False, actor_user_id=actor_user_id, iso_now=iso_now,
            fee_acknowledgment=fee_acknowledgment, freeze_report=None,
            eligible_ids=eligible_ids,
        )
        slot_rows = _q(
            conn,
            "SELECT slot_id, status, content FROM patent.spec_slots WHERE tenant_id=%s AND matter_id=%s ORDER BY slot_id",
            (tenant_id, matter_id),
        )
        slots = []
        for slot in slot_rows:
            content = slot["content"] or {}
            slots.append({
                "slotId": slot["slot_id"],
                "claimElementIds": content.get("claimElementIds", []),
                "claimIds": content.get("claimIds", []),
            })
        impact = impacted_slots(base["claim_tree"], new_tree, slots)
        for item in impact["impacts"]:
            conn.execute(
                """INSERT INTO patent.claim_revision_impacts
                     (tenant_id, matter_id, from_revision_id, to_revision_id, slot_id,
                      impacted, reason, created_at)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
                (tenant_id, matter_id, base_revision_id, row["revision_id"],
                 item["slotId"], item["impacted"], item["reason"], iso_now),
            )
            if item["impacted"]:
                conn.execute(
                    "UPDATE patent.spec_slots SET status='needs_redraft', updated_at=%s WHERE tenant_id=%s AND matter_id=%s AND slot_id=%s",
                    (iso_now, tenant_id, matter_id, item["slotId"]),
                )
        return {
            "revisionId": str(row["revision_id"]), "revisionNumber": row["revision_number"],
            "contentHash": row["content_hash"], "status": row["status"],
            "requiresRefreeze": True, **impact,
        }
