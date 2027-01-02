"""Layer 1 deterministic checks, As-Filed Baseline audit, canonical review
report, Layer 2 cross-family two-judge rubrics, waiver loading and the 3-round
typed-fix verification loop.

Only the outer model/judge/repair adapter boundary is injected. All scoring,
minimum-score gating, lifecycle transitions, authority checks and persistence
run as real code against Postgres.
"""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
import json
import re
from typing import Any, Callable, Literal, Protocol

from psycopg import Connection
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from .claim_tree import claim_tree_hash, normalize_claim_tree
from .kg import (
    DisclosureKG, JsonObject, _iso, canonical_json, is_eligible_provenance,
    set_tenant_context,
)
from .slot_drafting import (
    SlotDraftError, apply_spec_edit, assemble_specification, persist_spec_revision,
)

RUBRIC_VERSION = "production-rubrics-v1"
REPORT_VERSION = "review-report-v1"
AXES: tuple[str, ...] = (
    "detectability", "divided_infringement", "eligibility", "enablement", "anti_parroting",
)
STAGES: tuple[str, ...] = (
    "INTAKE", "DISCLOSURE_KG", "INTERVIEW", "CLAIM_TREE", "CLAIM_FREEZE",
    "SLOT_DRAFTING", "LAYER1_CHECKS", "LAYER2_JUDGES", "FIX_LOOP",
    "AS_FILED_AUDIT", "EXPORT", "COMPLETE",
)
VERDICTS: tuple[str, ...] = ("PASS", "BLOCKED", "AWAITING_HUMAN", "WARN")
FINDING_STATUSES: tuple[str, ...] = ("open", "resolved", "waived", "stale")
FIX_CLASSES: tuple[str, ...] = (
    "GROUNDING_GAP", "CLAIM_SCOPE", "SPEC_SUPPORT", "ELIGIBILITY_EVIDENCE", "FORMAT_PARITY",
)
SEVERITIES: tuple[str, ...] = ("hard_block", "soft_block", "warning", "advisory")
THRESHOLDS = {
    "detectability": {"pass": 0.70, "softMin": 0.50, "everyIndependentMin": 0.50},
    "divided_infringement": {"maxActors": 1},
    "eligibility": {"pass": 0.75, "softMin": 0.60},
    "enablement": {"pass": 0.75},
    "anti_parroting": {"mechanismPass": 0.75},
    "parroting_overlap": {"warn": 0.30, "trigger": 0.50},
}


class VerificationError(ValueError):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


# ---------------------------------------------------------------------------
# Layer 1 deterministic checks.
# ---------------------------------------------------------------------------
def normalized_words(text: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", text.casefold())


def ngram_set(tokens: list[str], n: int = 5) -> set[tuple[str, ...]]:
    if len(tokens) < n:
        return {tuple(tokens)} if tokens else set()
    return {tuple(tokens[i:i + n]) for i in range(len(tokens) - n + 1)}


def _claim_texts(claims: Any) -> list[JsonObject]:
    if isinstance(claims, list):
        return list(claims)
    if isinstance(claims, dict) and "claims" in claims:
        return list(claims["claims"])
    return [claim.model_dump(mode="json") for claim in normalize_claim_tree(claims).claims]


def claim_parroting_overlap(claims: Any, spec_text: str) -> JsonObject:
    spec_ngrams = ngram_set(normalized_words(spec_text))
    per_claim: list[JsonObject] = []
    worst = 0.0
    for claim in _claim_texts(claims):
        text = str(claim.get("text", ""))
        tokens = normalized_words(text)
        grams = ngram_set(tokens)
        if not grams:
            score = 0.0
        else:
            shared = len(grams & spec_ngrams)
            score = round(shared / len(grams), 4)
        worst = max(worst, score)
        per_claim.append({"claimId": claim.get("id", ""), "score": score,
                          "overlap": score})
    score = round(worst, 4)
    warned = score >= THRESHOLDS["parroting_overlap"]["warn"]
    triggered = score >= THRESHOLDS["parroting_overlap"]["trigger"]
    return {
        "score": score, "warnThreshold": THRESHOLDS["parroting_overlap"]["warn"],
        "triggerThreshold": THRESHOLDS["parroting_overlap"]["trigger"],
        "warned": warned, "triggered": triggered, "perClaim": per_claim,
    }


_FUNCTIONAL_PATTERNS = (
    re.compile(r"\b(?:configured|adapted|operative|arranged|constructed|programmed)\s+to\s+([a-z][a-z0-9\s-]{2,80})", re.I),
    re.compile(r"\bmeans\s+for\s+([a-z][a-z0-9\s-]{2,80})", re.I),
    re.compile(r"\bfor\s+([a-z]+ing(?:\s+[a-z][a-z0-9-]*){0,4})", re.I),
)


def extract_functional_terms(claims: Any) -> list[JsonObject]:
    terms: list[JsonObject] = []
    seen: set[tuple[str, str]] = set()
    for claim in _claim_texts(claims):
        for element in claim.get("elements", []):
            text = str(element.get("text", claim.get("text", "")))
            for pattern in _FUNCTIONAL_PATTERNS:
                for match in pattern.finditer(text):
                    phrase = re.split(r"[.;,)]", match.group(1), maxsplit=1)[0].strip()
                    if not phrase:
                        continue
                    key = (str(claim.get("id", "")), phrase.casefold())
                    if key in seen:
                        continue
                    seen.add(key)
                    terms.append({
                        "claimId": claim.get("id", ""),
                        "elementId": element.get("id"),
                        "term": phrase,
                    })
    return terms


def _paragraph_has_eligible_evidence(paragraph: JsonObject, eligible_ids: set[str]) -> bool:
    refs = paragraph.get("evidenceRefs", [])
    return bool(refs) and all(ref in eligible_ids for ref in refs)


def unmapped_functional_terms(
    claims: Any, assembly: JsonObject, kg: DisclosureKG,
) -> JsonObject:
    eligible_ids = kg.eligible_node_ids()
    paragraphs = [
        paragraph
        for section in assembly.get("sections", [])
        for paragraph in section.get("paragraphs", [])
    ]
    terms = extract_functional_terms(claims)
    mappings: list[JsonObject] = []
    unmapped: list[JsonObject] = []
    for entry in terms:
        term_tokens = set(_significant_tokens(entry["term"]))
        mapped_to: list[str] = []
        for paragraph in paragraphs:
            paragraph_tokens = set(_significant_tokens(paragraph.get("text", "")))
            if term_tokens and term_tokens <= paragraph_tokens and _paragraph_has_eligible_evidence(paragraph, eligible_ids):
                mapped_to.append(paragraph["paragraphId"])
        if mapped_to:
            mappings.append({**entry, "paragraphIds": mapped_to, "mapped": True})
        else:
            unmapped.append({**entry, "mapped": False})
    return {"functionalTerms": terms, "mappings": mappings, "unmapped": unmapped}


_STOPWORDS = frozenset({
    "the", "a", "an", "and", "or", "of", "to", "for", "with", "in", "by", "is",
    "are", "that", "which", "wherein", "comprising", "including", "said", "at",
    "least", "one", "from", "on", "as", "be", "configured", "based", "method",
    "system", "device", "apparatus", "claim", "invention", "step", "process", "medium",
})


def _significant_tokens(text: str) -> list[str]:
    return [
        word for word in re.findall(r"[a-z0-9]+", text.casefold())
        if word not in _STOPWORDS and len(word) > 1
    ]


_ANTECEDENT_RE = re.compile(
    r"\b(?:the|said)\s+([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*){0,2})", re.I,
)


def antecedent_and_support_checks(
    claims: Any, assembly: JsonObject,
) -> JsonObject:
    claim_list = _claim_texts(claims)
    spec_text = " ".join(
        paragraph.get("text", "")
        for section in assembly.get("sections", [])
        for paragraph in section.get("paragraphs", [])
    )
    spec_tokens = set(normalized_words(spec_text))
    findings: list[JsonObject] = []
    earlier_claims: list[str] = []
    for claim in claim_list:
        claim_id = str(claim.get("id", ""))
        claim_text = str(claim.get("text", ""))
        prior_tokens = set(spec_tokens)
        for prior in earlier_claims:
            prior_tokens.update(normalized_words(prior))
        for match in _ANTECEDENT_RE.finditer(claim_text):
            phrase = match.group(1).strip()
            tokens = [word for word in normalized_words(phrase) if word not in _STOPWORDS]
            if not tokens:
                continue
            # Check the last noun of the phrase; generic preambles are excluded.
            if phrase.casefold() in {"method", "system", "device", "apparatus", "invention", "process"}:
                continue
            if tokens[-1] not in prior_tokens and not all(token in prior_tokens for token in tokens):
                findings.append({
                    "ruleId": "ANTECEDENT_SUPPORT", "targetId": f"{claim_id}:{phrase}",
                    "code": "ANTECEDENT_MISSING", "severity": "hard_block",
                    "message": f"Antecedent '{phrase}' lacks earlier support in the specification or earlier claims.",
                    "claimId": claim_id, "term": phrase,
                })
        elements = claim.get("elements", [])
        if elements:
            for element in elements:
                element_tokens = _significant_tokens(str(element.get("text", "")))
                if element_tokens and not any(token in spec_tokens for token in element_tokens):
                    findings.append({
                        "ruleId": "ANTECEDENT_SUPPORT", "targetId": element.get("id", claim_id),
                        "code": "CLAIM_SUPPORT_MISSING", "severity": "hard_block",
                        "message": "Claim element has no support in the specification.",
                        "claimId": claim_id, "elementId": element.get("id"),
                    })
        else:
            tokens = _significant_tokens(claim_text)
            if tokens and not any(token in spec_tokens for token in tokens):
                findings.append({
                    "ruleId": "ANTECEDENT_SUPPORT", "targetId": claim_id,
                    "code": "CLAIM_SUPPORT_MISSING", "severity": "hard_block",
                    "message": "Claim has no support in the specification.",
                    "claimId": claim_id,
                })
        earlier_claims.append(claim_text)
    return {"findings": findings, "passed": not findings}


def scan_model_hypothesis_references(value: Any, *, path: str = "$") -> list[JsonObject]:
    findings: list[JsonObject] = []

    def walk(node: Any, current: str) -> None:
        if isinstance(node, dict):
            if str(node.get("provenance", "")) == "MODEL_HYPOTHESIS":
                findings.append({
                    "ruleId": "MODEL_HYPOTHESIS", "targetId": current,
                    "code": "MODEL_HYPOTHESIS_REFERENCE", "severity": "hard_block",
                    "message": "MODEL_HYPOTHESIS entries never serialize or ground verified output.",
                })
            for key, item in node.items():
                if key in ("hypotheses", "quarantined"):
                    findings.append({
                        "ruleId": "MODEL_HYPOTHESIS", "targetId": f"{current}.{key}",
                        "code": "MODEL_HYPOTHESIS_REFERENCE", "severity": "hard_block",
                        "message": "Quarantined hypotheses never serialize into verified output.",
                    })
                walk(item, f"{current}.{key}")
        elif isinstance(node, list):
            for index, item in enumerate(node):
                walk(item, f"{current}[{index}]")
        elif isinstance(node, str):
            if re.fullmatch(r"HYP\d{4}", node):
                findings.append({
                    "ruleId": "MODEL_HYPOTHESIS", "targetId": current,
                    "code": "MODEL_HYPOTHESIS_REFERENCE", "severity": "hard_block",
                    "message": "Quarantined hypothesis id referenced.",
                })

    walk(value, path)
    # De-duplicate by target/code.
    unique: dict[tuple[str, str], JsonObject] = {}
    for item in findings:
        unique[(item["targetId"], item["code"])] = item
    return list(unique.values())


def check_evidence_refs_eligible(value: Any, eligible_ids: set[str]) -> list[JsonObject]:
    findings: list[JsonObject] = []
    if not isinstance(value, dict):
        return findings
    for section in value.get("sections", []):
        for paragraph in section.get("paragraphs", []):
            for ref in paragraph.get("evidenceRefs", []):
                if ref not in eligible_ids:
                    code = "MODEL_HYPOTHESIS_REFERENCE" if str(ref).startswith("HYP") else "INELIGIBLE_EVIDENCE_REFERENCE"
                    findings.append({
                        "ruleId": "EVIDENCE_PROVENANCE", "targetId": paragraph.get("paragraphId", "$"),
                        "code": code, "severity": "hard_block",
                        "message": "Only Eligible Evidence may ground specification paragraphs.",
                        "evidenceRef": ref,
                    })
    return findings


def technical_effect_trace(
    kg: DisclosureKG, assembly: JsonObject,
) -> JsonObject:
    eligible_ids = kg.eligible_node_ids()
    trace: dict[str, list[str]] = {}
    findings: list[JsonObject] = []
    related_by_effect: dict[str, set[str]] = {}
    for edge in kg.eligible_edges():
        for endpoint in (edge.fromNodeId, edge.toNodeId):
            pass
    for node in kg.eligible_nodes():
        if node.type != "TECHNICAL_EFFECT":
            continue
        related = {node.id}
        for edge in kg.eligible_edges():
            if edge.fromNodeId == node.id:
                related.add(edge.toNodeId)
            if edge.toNodeId == node.id:
                related.add(edge.fromNodeId)
        related_by_effect[node.id] = related
        hits: list[str] = []
        for section in assembly.get("sections", []):
            for paragraph in section.get("paragraphs", []):
                refs = set(paragraph.get("evidenceRefs", []))
                if refs & related and all(ref in eligible_ids for ref in refs):
                    hits.append(paragraph["paragraphId"])
        trace[node.id] = hits
        if not hits:
            findings.append({
                "ruleId": "TECHNICAL_EFFECT_TRACE", "targetId": node.id,
                "code": "TECHNICAL_EFFECT_TRACE_MISSING", "severity": "hard_block",
                "message": "Eligible technical effect has no deterministic KG-to-spec trace.",
                "evidenceRef": node.id,
            })
    return {"trace": trace, "findings": findings}


def formatting_length_checks(
    assembly: JsonObject, claims: Any, *, title: str | None = None,
) -> list[JsonObject]:
    findings: list[JsonObject] = []
    sections = assembly.get("sections", [])
    order_rank = {"background": 1, "drawings": 2, "details": 3, "summary": 4, "abstract": 5}
    previous_rank = 0
    previous_slot_number = 0
    counter = 0
    for section in sections:
        kind = section.get("kind")
        rank = order_rank.get(str(kind), 99)
        if rank < previous_rank:
            findings.append({
                "ruleId": "FORMAT", "targetId": section.get("slotId", "sections"),
                "code": "SECTION_ORDER_INVALID", "severity": "hard_block",
                "message": "Sections must be ordered Background, drawings, Detailed Description, Summary, Abstract.",
            })
        previous_rank = rank
        slot_id = str(section.get("slotId", ""))
        if slot_id.startswith("details-"):
            try:
                slot_number = int(slot_id.split("-", 1)[1])
                if slot_number < previous_slot_number:
                    findings.append({
                        "ruleId": "FORMAT", "targetId": slot_id,
                        "code": "TOPIC_ORDER_INVALID", "severity": "hard_block",
                        "message": "Detailed Description topics must stay in code-owned order.",
                    })
                previous_slot_number = slot_number
            except ValueError:
                pass
        if not section.get("heading"):
            findings.append({
                "ruleId": "FORMAT", "targetId": section.get("slotId", "sections"),
                "code": "HEADING_MISSING", "severity": "hard_block",
                "message": "Every section requires a code-owned heading.",
            })
        for paragraph in section.get("paragraphs", []):
            counter += 1
            expected = f"[{counter:04d}]"
            if paragraph.get("number") != expected:
                findings.append({
                    "ruleId": "FORMAT", "targetId": paragraph.get("paragraphId", "paragraph"),
                    "code": "PARAGRAPH_NUMBERING_INVALID", "severity": "hard_block",
                    "message": "Paragraph numbering must be sequential and code-owned.",
                    "expected": expected, "actual": paragraph.get("number"),
                })
            if not str(paragraph.get("text", "")).strip():
                findings.append({
                    "ruleId": "FORMAT", "targetId": paragraph.get("paragraphId", "paragraph"),
                    "code": "PARAGRAPH_EMPTY", "severity": "hard_block",
                    "message": "Empty paragraphs are not allowed.",
                })
            if len(str(paragraph.get("text", ""))) > 4000:
                findings.append({
                    "ruleId": "FORMAT", "targetId": paragraph.get("paragraphId", "paragraph"),
                    "code": "PARAGRAPH_TOO_LONG", "severity": "hard_block",
                    "message": "Paragraph exceeds length limit.",
                })
    abstract_sections = [section for section in sections if section.get("kind") == "abstract"]
    abstract_words = sum(
        len(str(paragraph.get("text", "")).split())
        for section in abstract_sections for paragraph in section.get("paragraphs", [])
    )
    if abstract_words > 150:
        findings.append({
            "ruleId": "FORMAT", "targetId": "abstract", "code": "ABSTRACT_TOO_LONG",
            "severity": "hard_block",
            "message": f"Abstract has {abstract_words} words; maximum is 150.",
            "wordCount": abstract_words,
        })
    if title is not None and len(str(title).split()) > 15:
        findings.append({
            "ruleId": "FORMAT", "targetId": "title", "code": "TITLE_TOO_LONG",
            "severity": "hard_block", "message": "Title exceeds 15 words.",
        })
    claim_list = _claim_texts(claims) if claims else []
    if claim_list and not any(section.get("kind") == "details" and section.get("paragraphs") for section in sections):
        findings.append({
            "ruleId": "FORMAT", "targetId": "details", "code": "MISSING_DETAILED_DESCRIPTION",
            "severity": "hard_block",
            "message": "Detailed Description slots must contain grounded paragraphs.",
        })
    return findings


def build_evidence_trace_map(
    kg: DisclosureKG | JsonObject | None, claims: Any, assembly: JsonObject,
) -> JsonObject:
    trace: JsonObject = {}
    eligible_ids: set[str] = set()
    if kg is not None:
        model = kg if isinstance(kg, DisclosureKG) else DisclosureKG.model_validate(kg)
        eligible_ids = model.eligible_node_ids()
        for node in model.nodes:
            trace[node.id] = {
                "kind": "kg_node", "type": node.type,
                "provenance": node.provenance,
                "eligible": is_eligible_provenance(node.provenance, node.derivationRuleId),
                "sourceId": node.sourceId, "refs": [],
            }
        for edge in model.edges:
            trace[edge.id] = {
                "kind": "kg_edge", "type": edge.type,
                "provenance": edge.provenance,
                "eligible": is_eligible_provenance(edge.provenance, edge.derivationRuleId),
                "refs": [edge.fromNodeId, edge.toNodeId],
            }
        for source in model.sources:
            trace[source.sourceId] = {
                "kind": "source", "contentSha256": source.contentSha256,
                "refs": [node.id for node in model.nodes if node.sourceId == source.sourceId],
            }
        for hypothesis in model.hypotheses:
            trace[hypothesis.id] = {
                "kind": "hypothesis", "provenance": "MODEL_HYPOTHESIS",
                "eligible": False, "status": hypothesis.status,
                "refs": [],
            }
    if claims:
        claim_list = _claim_texts(claims)
        for claim in claim_list:
            trace[str(claim.get("id", ""))] = {
                "kind": "claim", "type": claim.get("type"),
                "isIndependent": claim.get("isIndependent"),
                "refs": [element.get("id") for element in claim.get("elements", [])],
            }
            for element in claim.get("elements", []):
                trace[str(element.get("id", ""))] = {
                    "kind": "claim_element", "claimId": claim.get("id"),
                    "kgNodeIds": list(element.get("kgNodeIds", [])),
                    "eligibleLinks": [node_id for node_id in element.get("kgNodeIds", []) if node_id in eligible_ids],
                    "refs": [],
                }
    for section in assembly.get("sections", []):
        for paragraph in section.get("paragraphs", []):
            paragraph_id = paragraph["paragraphId"]
            trace[paragraph_id] = {
                "kind": "paragraph", "slotId": section.get("slotId"),
                "textRef": paragraph_id,
                "evidenceRefs": list(paragraph.get("evidenceRefs", [])),
                "figureRefs": list(paragraph.get("figureRefs", [])),
                "paragraphRefs": list(paragraph.get("paragraphRefs", [])),
                "refs": list(paragraph.get("evidenceRefs", [])) + list(paragraph.get("paragraphRefs", [])),
            }
            for ref in paragraph.get("evidenceRefs", []):
                if ref in trace and isinstance(trace[ref], dict):
                    trace[ref].setdefault("refs", []).append(paragraph_id)
    return trace


def run_layer1(
    kg: DisclosureKG | JsonObject,
    claims: Any,
    assembly: JsonObject,
    *,
    title: str | None = None,
    baseline_audit: JsonObject | None = None,
    extra_findings: list[JsonObject] | None = None,
) -> JsonObject:
    kg_model = kg if isinstance(kg, DisclosureKG) else DisclosureKG.model_validate(kg)
    eligible_ids = kg_model.eligible_node_ids()
    findings: list[JsonObject] = []
    findings.extend(antecedent_and_support_checks(claims, assembly)["findings"])
    findings.extend(scan_model_hypothesis_references({"assembly": assembly, "claims": claims}))
    findings.extend(check_evidence_refs_eligible(assembly, eligible_ids))
    unmapped = unmapped_functional_terms(claims, assembly, kg_model)
    for entry in unmapped["unmapped"]:
        findings.append({
            "ruleId": "ENABLEMENT", "targetId": entry.get("elementId") or entry.get("claimId") or "claims",
            "code": "UNMAPPED_FUNCTIONAL_TERM", "severity": "hard_block",
            "message": "Functional claim term lacks a grounded spec mechanism mapping.",
            "term": entry["term"], "claimId": entry.get("claimId"),
        })
    overlap = claim_parroting_overlap(claims, assembly.get("fullText", ""))
    if overlap["warned"]:
        findings.append({
            "ruleId": "ANTI_PARROTING", "targetId": "claims",
            "code": "CLAIM_PARROTING_OVERLAP",
            "severity": "hard_block" if overlap["triggered"] else "warning",
            "message": "Normalized 5-gram claim/spec overlap reached the parroting threshold.",
            "score": overlap["score"], "warnThreshold": overlap["warnThreshold"],
            "triggerThreshold": overlap["triggerThreshold"],
            "triggered": overlap["triggered"],
        })
    effect_trace = technical_effect_trace(kg_model, assembly)
    findings.extend(effect_trace["findings"])
    findings.extend(formatting_length_checks(assembly, claims, title=title))
    if baseline_audit is not None:
        findings.extend(baseline_audit.get("findings", []))
    findings.extend(extra_findings or [])
    # Deterministic de-duplication by signature, preserving first occurrence.
    unique: dict[tuple[str, str, str], JsonObject] = {}
    for finding in findings:
        key = (finding["ruleId"], finding["targetId"], finding["code"])
        if key not in unique:
            unique[key] = finding
    deduped = list(unique.values())
    hard_blocks = [item for item in deduped if item["severity"] == "hard_block"]
    return {
        "stage": "LAYER1_CHECKS",
        "passed": len(hard_blocks) == 0,
        "findings": deduped,
        "hardBlocks": hard_blocks,
        "overlap": overlap,
        "functionalTerms": unmapped,
        "technicalEffectTrace": effect_trace["trace"],
        "evidenceTraceMap": build_evidence_trace_map(kg_model, claims, assembly),
    }


# ---------------------------------------------------------------------------
# Immutable As-Filed Baseline and added-matter audit.
# ---------------------------------------------------------------------------
def baseline_hash(ir: JsonObject) -> str:
    return sha256(canonical_json(ir).encode("utf-8")).hexdigest()


def _all_strings(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        strings: list[str] = []
        for key in sorted(value):
            strings.extend(_all_strings(value[key]))
        return strings
    if isinstance(value, list):
        strings = []
        for item in value:
            strings.extend(_all_strings(item))
        return strings
    return []


def _draft_units(draft: Any) -> list[JsonObject]:
    units: list[JsonObject] = []
    if not isinstance(draft, dict):
        return units
    claims_source = draft.get("claims")
    if isinstance(claims_source, list):
        for claim in claims_source:
            if not isinstance(claim, dict):
                continue
            elements = claim.get("elements")
            if isinstance(elements, list) and elements:
                for element in elements:
                    units.append({
                        "targetId": str(element.get("id", claim.get("id", "claim"))),
                        "kind": "claim_element",
                        "text": str(element.get("text", "")),
                    })
            else:
                text = str(claim.get("text", ""))
                for index, part in enumerate(re.split(r";", text)):
                    if part.strip():
                        units.append({"targetId": f"{claim.get('id', 'claim')}.part{index + 1}",
                                      "kind": "claim", "text": part.strip()})
    if isinstance(draft.get("assembly"), dict):
        for section in draft["assembly"].get("sections", []):
            for paragraph in section.get("paragraphs", []):
                text = str(paragraph.get("text", ""))
                sentences = [part.strip() for part in re.split(r"(?<=[.!?])\s+", text) if part.strip()]
                for index, sentence in enumerate(sentences, 1):
                    units.append({
                        "targetId": f"{paragraph.get('paragraphId', 'p')}.s{index}",
                        "paragraphId": paragraph.get("paragraphId"),
                        "kind": "specification_sentence", "text": sentence,
                    })
    if isinstance(draft.get("specification"), dict):
        specification = draft["specification"]
        paragraphs = specification.get("paragraphs")
        if isinstance(paragraphs, list):
            for paragraph in paragraphs:
                if isinstance(paragraph, dict):
                    units.append({
                        "targetId": str(paragraph.get("id", "p")),
                        "kind": "specification_paragraph",
                        "text": str(paragraph.get("text", "")),
                    })
                elif isinstance(paragraph, str):
                    units.append({"targetId": "p", "kind": "specification_paragraph", "text": paragraph})
        elif isinstance(specification.get("text"), str):
            for index, sentence in enumerate(re.split(r"(?<=[.!?])\s+", specification["text"]), 1):
                if sentence.strip():
                    units.append({"targetId": f"spec.s{index}", "kind": "specification_sentence",
                                  "text": sentence.strip()})
    if not units:
        # Generic draft IR fallback.
        for index, string in enumerate(_all_strings(draft), 1):
            if string.strip():
                units.append({"targetId": f"draft.s{index}", "kind": "draft_text",
                              "text": string.strip()})
    return units


def audit_added_matter(
    baseline_ir: JsonObject,
    draft: Any,
    *,
    derivations: dict[str, str] | None = None,
) -> JsonObject:
    baseline_text = " ".join(_all_strings(baseline_ir))
    baseline_tokens = normalized_words(baseline_text)
    baseline_token_set = set(baseline_tokens)
    baseline_ngrams = ngram_set(baseline_tokens)
    added: list[JsonObject] = []
    checked = 0
    for unit in _draft_units(draft):
        text = str(unit.get("text", "")).strip()
        if not text:
            continue
        checked += 1
        target_id = unit["targetId"]
        support = (derivations or {}).get(target_id)
        if support:
            support_tokens = normalized_words(support)
            if support_tokens and all(token in baseline_token_set for token in support_tokens):
                continue
        tokens = normalized_words(text)
        if not tokens:
            continue
        if len(tokens) < 5:
            sequence = tuple(tokens)
            derivable = any(
                tuple(baseline_tokens[i:i + len(tokens)]) == sequence
                for i in range(0, max(0, len(baseline_tokens) - len(tokens) + 1))
            )
        else:
            unit_ngrams = ngram_set(tokens)
            derivable = unit_ngrams <= baseline_ngrams
        if not derivable:
            added.append({
                "targetId": target_id, "kind": unit.get("kind"),
                "paragraphId": unit.get("paragraphId"),
                "text": text, "reason": "NOT_DIRECTLY_AND_UNAMBIGUOUSLY_DERIVABLE",
            })
    findings = [{
        "ruleId": "AS_FILED_BASELINE", "targetId": item["targetId"],
        "code": "ADDED_MATTER", "severity": "hard_block",
        "message": "Priority-claiming draft contains matter not in the As-Filed Baseline.",
        "text": item["text"],
    } for item in added]
    return {
        "checkedUnits": checked,
        "addedMatter": added,
        "hasAddedMatter": bool(added),
        "findings": findings,
        "baselineHash": baseline_hash(baseline_ir),
        "draftHash": baseline_hash(draft),
    }


def evaluate_priority_export_gate(
    *,
    baseline: JsonObject,
    draft: Any,
    resolution: JsonObject | None = None,
) -> JsonObject:
    priority_claiming = bool(baseline.get("priorityClaiming", baseline.get("priority_claiming", False)))
    audit = audit_added_matter(baseline.get("ir", {}), draft)
    if not priority_claiming:
        return {
            "priorityClaiming": False, "exportBlocked": False,
            "exportAllowed": True, "reason": "NOT_PRIORITY_CLAIMING",
            "audit": audit, "resolution": resolution,
        }
    if not audit["hasAddedMatter"]:
        return {
            "priorityClaiming": True, "exportBlocked": False,
            "exportAllowed": True, "reason": "NO_ADDED_MATTER",
            "audit": audit, "resolution": resolution,
        }
    valid_resolution = False
    if isinstance(resolution, dict):
        decision = resolution.get("decision")
        practitioner = resolution.get("practitionerUserId")
        reason = resolution.get("reason")
        if decision == "non_priority_new_matter" and isinstance(practitioner, str) and practitioner.strip() and isinstance(reason, str) and reason.strip():
            valid_resolution = True
    if valid_resolution:
        return {
            "priorityClaiming": True, "exportBlocked": False,
            "exportAllowed": True, "asNonPriorityNewMatter": True,
            "reason": "NON_PRIORITY_NEW_MATTER_DECISION",
            "audit": audit, "resolution": resolution,
        }
    return {
        "priorityClaiming": True, "exportBlocked": True,
        "exportAllowed": False, "reason": "ADDED_MATTER",
        "audit": audit, "resolution": resolution or None,
    }


def _q(conn: Connection[Any], query: str, params: tuple[Any, ...] = ()) -> list[JsonObject]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(query, params)
        return list(cur.fetchall()) if cur.description else []


def _one(conn: Connection[Any], query: str, params: tuple[Any, ...] = ()) -> JsonObject | None:
    rows = _q(conn, query, params)
    return rows[0] if rows else None


def seal_as_filed_baseline_db(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, kind: str,
    ir: JsonObject, priority_claiming: bool, actor_user_id: str, now: datetime | str,
) -> JsonObject:
    if kind not in ("provisional", "priority"):
        raise VerificationError("baseline_kind_invalid")
    iso_now = _iso(now)
    canonical = canonical_json(ir)
    digest = sha256(canonical.encode("utf-8")).hexdigest()
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        row = _one(
            conn,
            """INSERT INTO patent.as_filed_baselines
                 (tenant_id, matter_id, kind, ir, canonical_json, sha256, priority_claiming,
                  sealed_by_user_id, sealed_at, created_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
               ON CONFLICT (tenant_id, matter_id, sha256) DO NOTHING
               RETURNING baseline_id, sha256""",
            (tenant_id, matter_id, kind, Jsonb(ir), canonical, digest, priority_claiming,
             actor_user_id, iso_now, iso_now),
        )
        if row is None:
            row = _one(
                conn,
                "SELECT baseline_id, sha256 FROM patent.as_filed_baselines WHERE tenant_id=%s AND matter_id=%s AND sha256=%s",
                (tenant_id, matter_id, digest),
            )
        assert row is not None
        conn.execute(
            """INSERT INTO patent.audit_events
                 (tenant_id, matter_id, actor_user_id, event_type, subject_id, details, created_at)
               VALUES (%s, %s, %s, 'as_filed_baseline_sealed', %s, %s, %s)""",
            (tenant_id, matter_id, actor_user_id, row["baseline_id"],
             Jsonb({"sha256": digest, "kind": kind, "priorityClaiming": priority_claiming}), iso_now),
        )
        return {"baselineId": str(row["baseline_id"]), "sha256": row["sha256"],
                "priorityClaiming": priority_claiming, "kind": kind}


def record_added_matter_resolution_db(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, baseline_id: str,
    draft_hash: str, decision: str, reason: str, actor_user_id: str,
    jurisdiction: str, now: datetime | str,
) -> JsonObject:
    if decision not in ("narrowed", "removed", "non_priority_new_matter"):
        raise VerificationError("resolution_decision_invalid")
    if not reason or not reason.strip() or len(reason.strip()) > 1000:
        raise VerificationError("reason_required")
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        verified = _one(
            conn,
            "SELECT patent.is_verified_practitioner(%s, %s, %s, %s) AS verified",
            (tenant_id, actor_user_id, jurisdiction, iso_now),
        )
        if not verified or not verified["verified"]:
            raise VerificationError("verified_practitioner_required")
        row = _one(
            conn,
            """INSERT INTO patent.added_matter_resolutions
                 (tenant_id, matter_id, baseline_id, draft_hash, decision, practitioner_user_id,
                  reason, details, created_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
               RETURNING resolution_id""",
            (tenant_id, matter_id, baseline_id, draft_hash, decision, actor_user_id,
             reason.strip(), Jsonb({"jurisdiction": jurisdiction}), iso_now),
        )
        assert row is not None
        conn.execute(
            """INSERT INTO patent.audit_events
                 (tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
               VALUES (%s, %s, %s, 'added_matter_resolution', %s, %s, %s, %s)""",
            (tenant_id, matter_id, actor_user_id, row["resolution_id"], reason.strip(),
             Jsonb({"baselineId": baseline_id, "draftHash": draft_hash, "decision": decision}), iso_now),
        )
        return {"resolutionId": str(row["resolution_id"]), "decision": decision,
                "practitionerUserId": actor_user_id, "reason": reason.strip()}


# ---------------------------------------------------------------------------
# Canonical review report & lifecycle.
# ---------------------------------------------------------------------------
def finding_signature(rule_id: str, target_id: str, code: str) -> JsonObject:
    return {"ruleId": rule_id, "targetId": target_id, "code": code,
            "key": f"{rule_id}|{target_id}|{code}"}


def normalize_finding(finding: JsonObject, *, round_no: int) -> JsonObject:
    required = ("ruleId", "targetId", "code", "severity")
    for key in required:
        if key not in finding:
            raise VerificationError("finding_missing_field")
    if finding["severity"] not in SEVERITIES:
        raise VerificationError("finding_severity_invalid")
    signature = finding_signature(str(finding["ruleId"]), str(finding["targetId"]), str(finding["code"]))
    normalized = {
        **deepcopy(finding),
        "signature": {"ruleId": signature["ruleId"], "targetId": signature["targetId"], "code": signature["code"]},
        "signatureKey": signature["key"],
        "status": finding.get("status", "open"),
        "firstSeenRound": int(finding.get("firstSeenRound", round_no)),
        "lastSeenRound": round_no,
    }
    if normalized["status"] not in FINDING_STATUSES:
        raise VerificationError("finding_status_invalid")
    return normalized


def update_finding_lifecycle(
    previous: list[JsonObject] | None,
    current: list[JsonObject] | None,
    *,
    round_no: int,
    waived_signatures: set[str] | None = None,
    stale_targets: set[str] | None = None,
) -> list[JsonObject]:
    waived = waived_signatures or set()
    stale = stale_targets or set()
    prev = {item["signatureKey"]: item for item in (previous or [])}
    current_list = [normalize_finding(item, round_no=round_no) for item in (current or [])]
    result: dict[str, JsonObject] = {}
    for item in current_list:
        key = item["signatureKey"]
        old = prev.get(key)
        if old:
            item["firstSeenRound"] = int(old.get("firstSeenRound", round_no))
            if old.get("status") == "waived" and key in waived:
                item["status"] = "waived"
                if old.get("waiverId"):
                    item["waiverId"] = old["waiverId"]
            elif old.get("status") == "resolved":
                item["status"] = "open"
                item["firstSeenRound"] = round_no
        if key in waived:
            item["status"] = "waived"
        elif item["status"] not in ("waived",):
            item["status"] = "open"
        result[key] = item
    for key, old in prev.items():
        if key in result:
            continue
        carried = deepcopy(old)
        if old.get("status") == "open":
            carried["status"] = "stale" if old.get("targetId") in stale else "resolved"
            carried["resolvedRound"] = round_no
        carried["lastSeenRound"] = int(old.get("lastSeenRound", round_no))
        result[key] = carried
    return sorted(result.values(), key=lambda item: item["signatureKey"])


def build_review_report(
    *,
    run_id: str,
    matter_id: str,
    round_no: int,
    stage: str,
    verdict: str,
    findings: list[JsonObject] | None = None,
    questions: list[JsonObject] | None = None,
    judges: list[JsonObject] | None = None,
    disagreements: list[JsonObject] | None = None,
    waivers: list[JsonObject] | None = None,
    evidence_trace_map: JsonObject | None = None,
    fix_tasks: list[JsonObject] | None = None,
    escalations: list[JsonObject] | None = None,
    as_filed_audit: JsonObject | None = None,
    closed_rounds: list[JsonObject] | None = None,
) -> JsonObject:
    if stage not in STAGES:
        raise VerificationError("report_stage_invalid")
    if verdict not in VERDICTS:
        raise VerificationError("report_verdict_invalid")
    normalized_findings = [normalize_finding(item, round_no=round_no) for item in (findings or [])]
    report: JsonObject = {
        "schemaVersion": REPORT_VERSION,
        "runId": run_id,
        "matterId": matter_id,
        "round": round_no,
        "stage": stage,
        "verdict": verdict,
        "blocked": verdict in ("BLOCKED", "AWAITING_HUMAN"),
        "findings": normalized_findings,
        "openQuestions": [item for item in (questions or []) if item.get("status") != "answered"],
        "questions": list(questions or []),
        "judges": list(judges or []),
        "disagreements": list(disagreements or []),
        "waivers": list(waivers or []),
        "fixTasks": list(fix_tasks or []),
        "escalations": list(escalations or []),
        "evidenceTraceMap": evidence_trace_map or {},
        "asFiledAudit": as_filed_audit,
        "summary": {
            "findingCount": len(normalized_findings),
            "openCount": sum(1 for item in normalized_findings if item["status"] == "open"),
            "resolvedCount": sum(1 for item in normalized_findings if item["status"] == "resolved"),
            "waivedCount": sum(1 for item in normalized_findings if item["status"] == "waived"),
            "staleCount": sum(1 for item in normalized_findings if item["status"] == "stale"),
            "hardBlockCount": sum(1 for item in normalized_findings if item["severity"] == "hard_block" and item["status"] == "open"),
        },
    }
    if closed_rounds is not None:
        report["roundHistory"] = closed_rounds
    canonical = canonical_json(report)
    report["canonicalJson"] = canonical
    report["reportHash"] = sha256(canonical.encode("utf-8")).hexdigest()
    return report


def render_review_report(report: JsonObject) -> str:
    """Deterministic human-readable rendering of the canonical report."""
    lines = [
        f"# Review Report — {report['verdict']}",
        f"Stage: {report['stage']}",
        f"Matter: {report['matterId']}",
        f"Run: {report['runId']}",
        f"Round: {report['round']}",
        "",
        "## Findings",
    ]
    for finding in report.get("findings", []):
        lines.append(
            f"- [{finding.get('status')}] {finding['ruleId']} / {finding['targetId']} / "
            f"{finding['code']} ({finding['severity']}): {finding.get('message', '')}"
        )
    if not report.get("findings"):
        lines.append("- none")
    lines.extend(["", "## Judges"])
    for judge in report.get("judges", []):
        lines.append(
            f"- {judge.get('judgeId')} ({judge.get('kind')}, {judge.get('family')}, "
            f"temp={judge.get('temperature')}, rubric={judge.get('rubricVersion')})"
        )
        for axis in judge.get("axes", []):
            lines.append(
                f"  - {axis.get('axis')}: score={axis.get('score')} band={axis.get('band')} "
                f"rationale={axis.get('rationale', '')}"
            )
    if not report.get("judges"):
        lines.append("- none")
    lines.extend(["", "## Disagreements"])
    for disagreement in report.get("disagreements", []):
        lines.append(f"- {disagreement.get('axis')}: {disagreement.get('code')}")
    if not report.get("disagreements"):
        lines.append("- none")
    lines.extend(["", "## Waivers"])
    for waiver in report.get("waivers", []):
        lines.append(
            f"- {waiver.get('axis')} {waiver.get('tier')} mode={waiver.get('mode')} "
            f"verified={waiver.get('verifiedPractitioner')} reason={waiver.get('reason')}"
        )
    if not report.get("waivers"):
        lines.append("- none")
    lines.extend(["", "## Escalations"])
    for escalation in report.get("escalations", []):
        lines.append(f"- {escalation.get('code')}: {escalation.get('message', '')}")
    if not report.get("escalations"):
        lines.append("- none")
    lines.extend(["", "## Open Questions"])
    for question in report.get("openQuestions", []):
        lines.append(f"- {question.get('questionId', '')} {question.get('text', '')}")
    if not report.get("openQuestions"):
        lines.append("- none")
    lines.extend(["", "## Evidence Trace Map"])
    for key in sorted(report.get("evidenceTraceMap", {})):
        lines.append(f"- {key}: {json.dumps(report['evidenceTraceMap'][key], sort_keys=True)}")
    lines.append("")
    return "\n".join(lines)


def persist_review_report_db(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, report: JsonObject,
    actor_user_id: str, now: datetime | str,
) -> JsonObject:
    return persist_review_report(
        conn, tenant_id=tenant_id, matter_id=matter_id, report=report,
        actor_user_id=actor_user_id, now=now,
    )


def persist_review_report(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, report: JsonObject,
    actor_user_id: str, now: datetime | str,
) -> JsonObject:
    iso_now = _iso(now)
    canonical = report["canonicalJson"]
    report_hash = report["reportHash"]
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        row = _one(
            conn,
            """INSERT INTO patent.review_reports
                 (tenant_id, matter_id, run_id, report_version, stage, verdict,
                  report, canonical_json, report_hash, blocked, created_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
               RETURNING report_id""",
            (tenant_id, matter_id, report.get("runId"), REPORT_VERSION, report["stage"],
             report["verdict"], Jsonb(report), canonical, report_hash,
             bool(report["blocked"]), iso_now),
        )
        assert row is not None
        for finding in report.get("findings", []):
            conn.execute(
                """INSERT INTO patent.review_finding_lifecycles
                     (tenant_id, matter_id, run_id, signature_key, rule_id, target_id, code,
                      status, first_seen_round, last_seen_round, resolved_round, waiver_id, updated_at)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                   ON CONFLICT (tenant_id, matter_id, run_id, signature_key) DO UPDATE
                     SET status=EXCLUDED.status, last_seen_round=EXCLUDED.last_seen_round,
                         resolved_round=EXCLUDED.resolved_round, waiver_id=EXCLUDED.waiver_id,
                         updated_at=EXCLUDED.updated_at""",
                (tenant_id, matter_id, report["runId"], finding["signatureKey"],
                 finding["ruleId"], finding["targetId"], finding["code"], finding["status"],
                 int(finding.get("firstSeenRound", report["round"])),
                 int(finding.get("lastSeenRound", report["round"])),
                 finding.get("resolvedRound"),
                 finding.get("waiverId") if isinstance(finding.get("waiverId"), str) and re.fullmatch(r"[0-9a-f-]{36}", str(finding.get("waiverId"))) else None,
                 iso_now),
            )
        return {"reportId": str(row["report_id"]), "reportHash": report_hash}


# ---------------------------------------------------------------------------
# Layer 2 rubrics, judges, cross-family minimum-score gating.
# ---------------------------------------------------------------------------
class JudgeConfigError(VerificationError):
    pass


@dataclass
class StructuredJudge:
    judge_id: str
    model: str
    family: str
    evaluator: Callable[[str, JsonObject], JsonObject]
    rubric_version: str = RUBRIC_VERSION
    temperature: float = 0.0
    kind: str = "StructuredJudge"

    def evaluate(self, axis: str, payload: JsonObject) -> JsonObject:
        return self.evaluator(axis, payload)


@dataclass
class LLMJudge:
    judge_id: str
    model: str
    family: str
    evaluator: Callable[[str, JsonObject], JsonObject]
    rubric_version: str = RUBRIC_VERSION
    temperature: float = 0.0
    kind: str = "LLMJudge"

    def evaluate(self, axis: str, payload: JsonObject) -> JsonObject:
        return self.evaluator(axis, payload)


def _judge_meta(judge: Any) -> JsonObject:
    return {
        "judgeId": getattr(judge, "judge_id", getattr(judge, "judgeId", "")),
        "kind": getattr(judge, "kind", type(judge).__name__),
        "model": getattr(judge, "model", ""),
        "family": getattr(judge, "family", ""),
        "rubricVersion": getattr(judge, "rubric_version", getattr(judge, "rubricVersion", "")),
        "temperature": getattr(judge, "temperature", None),
    }


def validate_judge_panel(judges: list[Any], drafter_family: str) -> list[JsonObject]:
    errors: list[JsonObject] = []
    if len(judges) < 2:
        errors.append({"code": "MISSING_JUDGE", "message": "Two distinct judge model families are required; single-judge auto-pass is forbidden."})
        return errors
    if len(judges) > 2:
        errors.append({"code": "TOO_MANY_JUDGES", "message": "No third tie-breaking judge is permitted."})
    metas = [_judge_meta(judge) for judge in judges]
    families = [meta["family"] for meta in metas]
    if len(set(families)) != len(families):
        errors.append({"code": "CROSS_FAMILY_VIOLATION", "message": "Judges must belong to two distinct model families."})
    if any(not family or family == drafter_family for family in families):
        errors.append({"code": "CROSS_FAMILY_VIOLATION", "message": "Judges must exclude the drafter's model family."})
    kinds = [meta["kind"] for meta in metas]
    if "StructuredJudge" not in kinds or "LLMJudge" not in kinds:
        errors.append({"code": "JUDGE_KIND_REQUIRED", "message": "Panel requires StructuredJudge and LLMJudge with reasons."})
    for meta in metas:
        if meta["rubricVersion"] != RUBRIC_VERSION:
            errors.append({"code": "RUBRIC_VERSION_MISMATCH", "message": "Judge must use the pinned rubric version."})
        if meta["temperature"] not in (0, 0.0):
            errors.append({"code": "JUDGE_TEMPERATURE_NONZERO", "message": "Judge temperature must be 0."})
    return errors


def _band_eligibility(score: float) -> str:
    if score >= THRESHOLDS["eligibility"]["pass"]:
        return "pass"
    if score >= THRESHOLDS["eligibility"]["softMin"]:
        return "soft"
    return "hard"


def evaluate_axis_with_judge(
    axis: str, judge_result: JsonObject, payload: JsonObject, *, judge_kind: str,
) -> JsonObject:
    if not isinstance(judge_result, dict):
        raise VerificationError("judge_result_invalid")
    score = judge_result.get("score")
    if not isinstance(score, (int, float)) or isinstance(score, bool) or not 0 <= float(score) <= 1:
        raise VerificationError("judge_score_invalid")
    score = float(score)
    rationale = judge_result.get("rationale", "")
    if judge_kind == "LLMJudge" and (not isinstance(rationale, str) or not rationale.strip()):
        raise VerificationError("judge_reason_required")
    flags = judge_result.get("flags", {}) if isinstance(judge_result.get("flags"), dict) else {}
    band = "pass"
    reason = ""
    details: JsonObject = {"score": score, "rationale": rationale if isinstance(rationale, str) else ""}

    if axis == "detectability":
        claims = judge_result.get("claims")
        if not isinstance(claims, list):
            claims = payload.get("detectability", {}).get("claims")
        if isinstance(claims, list) and claims:
            entries = []
            for entry in claims:
                entries.append({
                    "claimId": entry.get("claimId", entry.get("id", "")),
                    "score": float(entry.get("score", 0.0)),
                    "tag": entry.get("tag", "server_blackbox"),
                })
        else:
            tag = str(judge_result.get("tag", payload.get("detectability", {}).get("tag", "server_blackbox")))
            entries = [{"claimId": "C1", "score": score, "tag": tag}]
        non_blackbox = [entry["score"] for entry in entries if entry["tag"] != "server_blackbox"]
        every_ok = all(entry["score"] >= THRESHOLDS["detectability"]["everyIndependentMin"] for entry in entries)
        best = max(non_blackbox) if non_blackbox else None
        if not every_ok or best is None or best < THRESHOLDS["detectability"]["softMin"]:
            band = "hard"
            reason = "detectability_hard_block"
        elif best >= THRESHOLDS["detectability"]["pass"]:
            band = "pass"
            reason = "detectability_pass"
        else:
            band = "soft"
            reason = "detectability_soft_tier"
        details["claims"] = entries
        details["bestNonBlackboxScore"] = best
    elif axis == "divided_infringement":
        facts = payload.get("dividedInfringement", {})
        single = facts.get("singleActorClean", True)
        count = int(facts.get("dividedActorsCount", facts.get("divided_actors_count", 1)))
        if "singleActorClean" in judge_result:
            single = judge_result["singleActorClean"]
        attribution = facts.get("akamaiAttribution", {})
        theory = attribution.get("theory") if isinstance(attribution, dict) else None
        basis = attribution.get("specificationBasis") if isinstance(attribution, dict) else None
        judge_confirmed = judge_result.get("akamaiAttributionConfirmed")
        if judge_confirmed is None and isinstance(attribution, dict):
            judge_confirmed = attribution.get("judgeConfirmed")
        attribution_ok = (
            single is True and count <= 1
        ) or (
            single is True and count > 1
            and theory in ("direction_control", "joint_enterprise")
            and isinstance(basis, str) and bool(basis.strip())
            and judge_confirmed is True
        )
        band = "pass" if single is True and (count <= 1 or attribution_ok) else "hard"
        if single is not True:
            band = "hard"
        reason = "single_actor_clean" if band == "pass" else "divided_actors_without_confirmed_akamai_basis"
        details.update({"singleActorClean": single, "dividedActorsCount": count,
                        "akamaiAttributionAccepted": bool(attribution_ok and count > 1)})
    elif axis == "eligibility":
        facts = payload.get("eligibility", {})
        purely = bool(flags.get("purelyBusinessMentalMath", facts.get("purelyBusinessMentalMath", False)))
        practical = facts.get("practicalApplicationBeyondGeneric", True)
        if "practicalApplicationBeyondGeneric" in flags:
            practical = flags["practicalApplicationBeyondGeneric"]
        india_step = facts.get("india10_4StepByStep", facts.get("stepByStepArchitectureFlow", True))
        if "india10_4StepByStep" in flags:
            india_step = flags["india10_4StepByStep"]
        if judge_result.get("purelyBusinessMentalMath") is True:
            purely = True
        technical_effect = facts.get("technicalEffectGrounded", True)
        if "technicalEffectGrounded" in flags:
            technical_effect = flags["technicalEffectGrounded"]
        score_band = _band_eligibility(score)
        if purely or practical is not True or india_step is not True or technical_effect is not True:
            band = "hard"
            reason = "eligibility_statutory_hard_block"
        else:
            band = score_band
            reason = f"eligibility_{score_band}"
        details.update({"purelyBusinessMentalMath": purely,
                        "practicalApplicationBeyondGeneric": practical,
                        "india10_4StepByStep": india_step,
                        "technicalEffectGrounded": technical_effect})
    elif axis == "enablement":
        facts = payload.get("enablement", {})
        unmapped = facts.get("unmappedFunctionalTermsCount", facts.get("unmappedFunctionalTerms", 0))
        if isinstance(unmapped, list):
            unmapped = len(unmapped)
        critical = facts.get("criticalUndueExperimentationGaps", 0)
        ungrounded_elements = facts.get("ungroundedMechanismElements", [])
        if isinstance(ungrounded_elements, (int, float)):
            ungrounded_elements = [ungrounded_elements] if ungrounded_elements else []
        if "unmappedFunctionalTerms" in flags:
            flag_unmapped = flags["unmappedFunctionalTerms"]
            unmapped = max(int(unmapped), len(flag_unmapped) if isinstance(flag_unmapped, list) else int(bool(flag_unmapped)))
        if "criticalUndueExperimentationGaps" in flags:
            critical = max(int(critical), int(flags["criticalUndueExperimentationGaps"] or 0))
        if score >= THRESHOLDS["enablement"]["pass"] and int(unmapped) == 0 and int(critical) == 0 and not ungrounded_elements:
            band = "pass"
            reason = "enablement_pass"
        else:
            band = "hard"
            reason = "enablement_hard_block"
        details.update({"unmappedFunctionalTermsCount": int(unmapped),
                        "criticalUndueExperimentationGaps": int(critical),
                        "ungroundedMechanismElements": list(ungrounded_elements)})
    elif axis == "anti_parroting":
        facts = payload.get("antiParroting", {})
        ungrounded_limitations = int(facts.get("ungroundedLimitationsCount", 0))
        ungrounded_assertions = int(facts.get("ungroundedAssertionsCount", 0))
        disposition = facts.get("disposition")
        inventor_ratified = bool(facts.get("inventorRatifiedIntoKg", False))
        if "ungroundedLimitationsCount" in flags:
            ungrounded_limitations = max(ungrounded_limitations, int(flags["ungroundedLimitationsCount"] or 0))
        if "ungroundedAssertionsCount" in flags:
            ungrounded_assertions = max(ungrounded_assertions, int(flags["ungroundedAssertionsCount"] or 0))
        epo_derivable = facts.get("epoGoldStandardDerivable", True)
        if "epoGoldStandardDerivable" in flags:
            epo_derivable = flags["epoGoldStandardDerivable"]
        mechanism_score = facts.get("mechanismJudgeScore")
        if mechanism_score is None:
            mechanism_score = judge_result.get("mechanismScore", score)
        mechanism_beyond = facts.get("mechanismBeyondClaimText", True)
        if "mechanismBeyondClaimText" in flags:
            mechanism_beyond = flags["mechanismBeyondClaimText"]
        if judge_result.get("zeroMechanismBeyondClaimText") is True:
            mechanism_beyond = False
        overlap = facts.get("overlapScore")
        hard = False
        ratification_prompt = False
        if ungrounded_limitations > 0 or ungrounded_assertions > 0:
            if disposition == "PROPOSED_REQUIRING_INVENTOR_SIGN_OFF" and inventor_ratified:
                pass
            elif disposition == "PROPOSED_REQUIRING_INVENTOR_SIGN_OFF":
                hard = True
                ratification_prompt = True
            else:
                hard = True
        if epo_derivable is False:
            hard = True
        if mechanism_beyond is False:
            hard = True
        if float(mechanism_score) < THRESHOLDS["anti_parroting"]["mechanismPass"]:
            hard = True
        if overlap is not None and float(overlap) >= THRESHOLDS["parroting_overlap"]["trigger"]:
            hard = True
        band = "hard" if hard else "pass"
        reason = ("anti_parroting_hard_block" if hard else "anti_parroting_pass")
        details.update({
            "ungroundedLimitationsCount": ungrounded_limitations,
            "ungroundedAssertionsCount": ungrounded_assertions,
            "epoGoldStandardDerivable": epo_derivable,
            "mechanismJudgeScore": float(mechanism_score),
            "mechanismBeyondClaimText": bool(mechanism_beyond),
            "disposition": disposition,
            "inventorRatifiedIntoKg": inventor_ratified,
            "ratificationPrompt": ratification_prompt,
        })
    else:
        raise VerificationError("rubric_axis_invalid")
    details["axis"] = axis
    details["band"] = band
    details["reason"] = reason
    if band == "soft" and axis == "detectability":
        details["requiresWaiverTier"] = "detectability_soft"
    elif band == "soft" and axis == "eligibility":
        details["requiresWaiverTier"] = "eligibility_101_3k_soft"
    elif band == "pass":
        details["requiresWaiverTier"] = None
    return details


_AXIS_PAYLOAD_KEYS: dict[str, tuple[str, ...]] = {
    "detectability": ("detectability",),
    "divided_infringement": ("divided_infringement", "dividedInfringement"),
    "eligibility": ("eligibility",),
    "enablement": ("enablement",),
    "anti_parroting": ("anti_parroting", "antiParroting"),
}


def _axis_payload_for_judge(axis: str, payload: JsonObject) -> JsonObject:
    # Send only the bounded axis facts to the outer model edge.
    keys = _AXIS_PAYLOAD_KEYS.get(axis, (axis,))
    axis_data: Any = {}
    for key in keys:
        if key in payload:
            axis_data = payload[key]
            break
    return {axis: axis_data}


def run_layer2(
    judges: list[Any],
    *,
    drafter_family: str,
    payload: JsonObject,
    rubric_version: str = RUBRIC_VERSION,
) -> JsonObject:
    errors = validate_judge_panel(judges, drafter_family)
    metas = [_judge_meta(judge) for judge in judges]
    if rubric_version != RUBRIC_VERSION:
        errors.append({"code": "RUBRIC_VERSION_MISMATCH", "message": "Pinned rubric version required."})
    judge_records: list[JsonObject] = []
    disagreements: list[JsonObject] = []
    axes_result: JsonObject = {}
    if errors:
        primary = errors[0]
        return {
            "status": "awaiting_human",
            "escalationCode": primary["code"],
            "errors": errors,
            "axes": {},
            "judges": [{"judge": meta, "axes": []} for meta in metas],
            "judgeRecords": [],
            "disagreements": [{"axis": "panel", **error} for error in errors],
            "rubricVersion": RUBRIC_VERSION,
        }
    for judge, meta in zip(judges, metas):
        record = {"judgeId": meta["judgeId"], "kind": meta["kind"], "model": meta["model"],
                  "family": meta["family"], "temperature": meta["temperature"],
                  "rubricVersion": meta["rubricVersion"], "axes": []}
        for axis in AXES:
            try:
                raw = judge.evaluate(axis, _axis_payload_for_judge(axis, payload))
                axis_result = evaluate_axis_with_judge(axis, raw, payload, judge_kind=meta["kind"])
            except VerificationError as error:
                return {
                    "status": "awaiting_human", "escalationCode": "JUDGE_EVALUATION_INVALID",
                    "errors": [{"code": "JUDGE_EVALUATION_INVALID", "message": str(error),
                                "judgeId": meta["judgeId"], "axis": axis}],
                    "axes": {}, "judges": [{"judge": meta, "axes": []}],
                    "judgeRecords": [], "disagreements": [],
                    "rubricVersion": RUBRIC_VERSION,
                }
            except Exception as error:
                return {
                    "status": "awaiting_human", "escalationCode": "MISSING_JUDGE",
                    "errors": [{"code": "MISSING_JUDGE", "message": "Judge failed to return an evaluation.",
                                "judgeId": meta["judgeId"], "axis": axis}],
                    "axes": {}, "judges": [{"judge": meta, "axes": []}],
                    "judgeRecords": [], "disagreements": [],
                    "rubricVersion": RUBRIC_VERSION,
                }
            # Attach axis identity to judge record.
            record["axes"].append({**axis_result, "axis": axis})
        judge_records.append(record)
    awaiting = False
    escalation_code: str | None = None
    for axis in AXES:
        first = next(item for item in judge_records[0]["axes"] if item["axis"] == axis)
        second = next(item for item in judge_records[1]["axes"] if item["axis"] == axis)
        if first["band"] != second["band"]:
            disagreements.append({
                "axis": axis, "code": "JUDGE_DISAGREEMENT",
                "judgeA": {"judgeId": judge_records[0]["judgeId"], "score": first["score"], "band": first["band"],
                           "rationale": first["rationale"]},
                "judgeB": {"judgeId": judge_records[1]["judgeId"], "score": second["score"], "band": second["band"],
                           "rationale": second["rationale"]},
            })
            awaiting = True
            escalation_code = escalation_code or "JUDGE_DISAGREEMENT"
        band = first["band"]
        axes_result[axis] = {
            "axis": axis, "band": band,
            "score": min(first["score"], second["score"]),
            "judgeScores": [first["score"], second["score"]],
            "rationales": [first["rationale"], second["rationale"]],
            "minimumScorePassed": band != "hard" or (first["score"] > 0 and second["score"] > 0),
            "requiresWaiverTier": (
                "detectability_soft" if axis == "detectability" and band == "soft"
                else "eligibility_101_3k_soft" if axis == "eligibility" and band == "soft"
                else None
            ),
            "ratificationPrompt": bool(first.get("ratificationPrompt") or second.get("ratificationPrompt")),
            "details": {"judgeA": first, "judgeB": second},
        }
        if first.get("ratificationPrompt") or second.get("ratificationPrompt"):
            awaiting = True
            escalation_code = escalation_code or "RATIFICATION_REQUIRED"
    status = "awaiting_human" if awaiting else (
        "blocked" if any(axis["band"] == "hard" for axis in axes_result.values()) else (
            "soft_tier" if any(axis["band"] == "soft" for axis in axes_result.values()) else "passed"
        )
    )
    return {
        "status": status,
        "escalationCode": escalation_code,
        "axes": axes_result,
        "judges": judge_records,
        "judgeRecords": [{"judge": meta, "axes": record["axes"]}
                         for meta, record in zip(metas, judge_records)],
        "disagreements": disagreements,
        "rubricVersion": RUBRIC_VERSION,
        "thresholds": THRESHOLDS,
    }


# ---------------------------------------------------------------------------
# Typed fixes and 3-round recursive verification loop.
# ---------------------------------------------------------------------------
_FIX_CLASS_BY_RULE = {
    "CLAIM_GROUNDING": "GROUNDING_GAP",
    "GROUNDING_GAP": "GROUNDING_GAP",
    "EVIDENCE_PROVENANCE": "GROUNDING_GAP",
    "MODEL_HYPOTHESIS": "GROUNDING_GAP",
    "ANTECEDENT_SUPPORT": "SPEC_SUPPORT",
    "ENABLEMENT": "SPEC_SUPPORT",
    "TECHNICAL_EFFECT_TRACE": "SPEC_SUPPORT",
    "ANTI_PARROTING": "SPEC_SUPPORT",
    "DETECTABILITY": "CLAIM_SCOPE",
    "DIVIDED_INFRINGEMENT": "CLAIM_SCOPE",
    "ELIGIBILITY": "ELIGIBILITY_EVIDENCE",
    "FORMAT": "FORMAT_PARITY",
    "AS_FILED_BASELINE": "SPEC_SUPPORT",
    "FROZEN_CLAIM_MUTATION": "CLAIM_SCOPE",
}
_RULE_BY_AXIS = {
    "detectability": ("DETECTABILITY", "CLAIM_SCOPE"),
    "divided_infringement": ("DIVIDED_INFRINGEMENT", "CLAIM_SCOPE"),
    "eligibility": ("ELIGIBILITY", "ELIGIBILITY_EVIDENCE"),
    "enablement": ("ENABLEMENT", "SPEC_SUPPORT"),
    "anti_parroting": ("ANTI_PARROTING", "SPEC_SUPPORT"),
}


def fix_class_for_finding(finding: JsonObject) -> str:
    rule = str(finding.get("ruleId", ""))
    if finding.get("code") in ("FEE_CAP_EXCEEDED", "MULTIPLE_DEPENDENT_DISALLOWED"):
        return "CLAIM_SCOPE"
    return _FIX_CLASS_BY_RULE.get(rule, "FORMAT_PARITY")


def build_fix_tasks(findings: list[JsonObject], *, round_no: int) -> list[JsonObject]:
    tasks: list[JsonObject] = []
    for finding in findings:
        if finding.get("status") in ("resolved", "waived", "stale"):
            continue
        if finding.get("severity") not in ("hard_block", "soft_block"):
            continue
        fix_class = fix_class_for_finding(finding)
        tasks.append({
            "fixClass": fix_class,
            "ruleId": finding["ruleId"], "targetId": finding["targetId"],
            "code": finding["code"], "severity": finding["severity"],
            "message": finding.get("message", ""),
            "round": round_no,
            "requiresHumanClaimRevision": fix_class == "CLAIM_SCOPE",
            "signatureKey": finding["signatureKey"],
        })
    # Stable deterministic order grouped by typed class.
    order = {name: index for index, name in enumerate(FIX_CLASSES)}
    tasks.sort(key=lambda task: (order.get(task["fixClass"], 99), task["signatureKey"]))
    return tasks


class RepairAdapter(Protocol):
    """Outer model edge allowed to propose spec-slot fixes; never frozen claims."""

    def repair(self, context: JsonObject, *, round_no: int) -> object: ...


def _expand_axis_findings(
    l2: JsonObject, *, waivers: dict[str, JsonObject], judged_round: int,
) -> tuple[list[JsonObject], list[JsonObject], list[JsonObject]]:
    """Return (findings, escalations, waived_findings) from Layer 2 axes."""
    findings: list[JsonObject] = []
    escalations: list[JsonObject] = []
    waived_findings: list[JsonObject] = []
    for axis_name, axis in (l2.get("axes") or {}).items():
        band = axis.get("band")
        rule_id, _fix = _RULE_BY_AXIS.get(axis_name, (axis_name.upper(), "SPEC_SUPPORT"))
        target_id = "claims" if axis_name in ("detectability", "divided_infringement", "anti_parroting") else "specification"
        if band == "hard":
            findings.append({
                "ruleId": rule_id, "targetId": target_id,
                "code": f"{rule_id}_HARD_BLOCK", "severity": "hard_block",
                "message": "Layer 2 rubric hard block.",
                "axis": axis_name, "judgeScores": axis.get("judgeScores"),
                "judgeRationales": axis.get("rationales"),
            })
        elif band == "soft":
            tier = axis.get("requiresWaiverTier")
            waiver = waivers.get(axis_name) or (waivers.get(tier) if tier else None)
            if waiver:
                finding = {
                    "ruleId": rule_id, "targetId": target_id,
                    "code": f"{rule_id}_SOFT_TIER", "severity": "soft_block",
                    "message": "Soft-tier finding waived under audited authority.",
                    "axis": axis_name, "waiverId": waiver.get("waiverId", waiver.get("waiver_id")),
                    "status": "waived",
                }
                waived_findings.append(finding)
                findings.append(finding)
            else:
                findings.append({
                    "ruleId": rule_id, "targetId": target_id,
                    "code": f"{rule_id}_SOFT_TIER", "severity": "soft_block",
                    "message": "Soft-tier finding requires revision or audited waiver.",
                    "axis": axis_name, "requiresWaiverTier": tier,
                    "judgeScores": axis.get("judgeScores"),
                })
        if axis.get("ratificationPrompt"):
            escalations.append({
                "code": "RATIFICATION_REQUIRED",
                "message": "Ungrounded limitation proposed for inventor sign-off and KG ratification.",
                "axis": axis_name,
            })
    for disagreement in l2.get("disagreements", []) or []:
        if disagreement.get("code") == "JUDGE_DISAGREEMENT":
            escalations.append({
                "code": "JUDGE_DISAGREEMENT",
                "message": "Two judges disagreed on an axis verdict; human review required.",
                "axis": disagreement.get("axis"),
            })
    return findings, escalations, waived_findings


def _load_waivers(
    conn: Connection[Any] | None, *, tenant_id: str, matter_id: str, run_id: str | None,
    actor_user_id: str, iso_now: str,
) -> dict[str, JsonObject]:
    if conn is None or run_id is None:
        return {}
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        rows = _q(
            conn,
            """SELECT waiver_id, axis, tier, mode, actor_user_id, jurisdiction,
                      verified_practitioner, authority_action_id, reason, details, created_at
                 FROM patent.verification_waivers
                WHERE run_id=%s ORDER BY created_at""",
            (run_id,),
        )
    mapped: dict[str, JsonObject] = {}
    for row in rows:
        record = {
            "waiverId": str(row["waiver_id"]), "axis": row["axis"], "tier": row["tier"],
            "mode": row["mode"], "actorUserId": row["actor_user_id"],
            "jurisdiction": row["jurisdiction"],
            "verifiedPractitioner": row["verified_practitioner"],
            "authorityActionId": str(row["authority_action_id"]) if row["authority_action_id"] else None,
            "reason": row["reason"], "details": row["details"],
            "createdAt": _iso(row["created_at"]),
        }
        mapped[str(row["axis"])] = record
        if row["axis"] == "eligibility_101_3k":
            mapped["eligibility"] = record
        mapped[str(row["tier"])] = record
    return mapped


def _create_run(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, claim_revision_id: str,
    spec_revision_id: str | None, baseline_id: str | None, drafter_family: str,
    cost_cap: float, actor_user_id: str, iso_now: str,
) -> str:
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        row = _one(
            conn,
            """INSERT INTO patent.verification_runs
                 (tenant_id, matter_id, claim_revision_id, spec_revision_id, baseline_id,
                  drafter_family, rubric_version, status, current_round, max_rounds,
                  cost_used, cost_cap, created_at, updated_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s, 'in_progress', 0, 3, 0, %s, %s, %s)
               RETURNING run_id""",
            (tenant_id, matter_id, claim_revision_id, spec_revision_id, baseline_id,
             drafter_family, RUBRIC_VERSION, cost_cap, iso_now, iso_now),
        )
        assert row is not None
        return str(row["run_id"])


def _update_run(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, run_id: str,
    actor_user_id: str, iso_now: str, status: str, round_no: int, cost_used: float,
    escalation_code: str | None, report_id: str | None, spec_revision_id: str | None = None,
) -> None:
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        conn.execute(
            """UPDATE patent.verification_runs
                  SET status=%s, current_round=%s, cost_used=%s, escalation_code=%s,
                      report_id=COALESCE(%s, report_id),
                      spec_revision_id=COALESCE(%s, spec_revision_id), updated_at=%s
                WHERE run_id=%s""",
            (status, round_no, cost_used, escalation_code, report_id, spec_revision_id, iso_now, run_id),
        )


def run_verification_loop(
    *,
    tenant_id: str,
    matter_id: str,
    claims: Any,
    kg: DisclosureKG | JsonObject,
    assembly: JsonObject,
    drafter_family: str,
    judges: list[Any],
    repair_adapter: RepairAdapter | None = None,
    title: str | None = None,
    baseline: JsonObject | None = None,
    baseline_resolution: JsonObject | None = None,
    waiver_requests: list[JsonObject] | None = None,
    conn: Connection[Any] | None = None,
    actor_user_id: str = "worker",
    now: datetime | str,
    claim_revision_id: str | None = None,
    spec_revision_id: str | None = None,
    baseline_id: str | None = None,
    max_rounds: int = 3,
    cost_cap: float = 10.0,
    judge_cost: float = 0.1,
    repair_cost: float = 0.1,
    initial_findings: list[JsonObject] | None = None,
    stale_targets: set[str] | None = None,
    payload_overrides: JsonObject | None = None,
) -> JsonObject:
    iso_now = _iso(now)
    if max_rounds != 3:
        raise VerificationError("verification_round_cap_is_three")
    kg_model = kg if isinstance(kg, DisclosureKG) else DisclosureKG.model_validate(kg)
    claims_model = claims if not isinstance(claims, list) else claims
    if isinstance(claims, list):
        claims_hash_doc = {"schemaVersion": "claim-tree-v1", "claims": claims}
    elif claims is None:
        claims_hash_doc = {"schemaVersion": "claim-tree-v1", "claims": []}
    elif isinstance(claims, dict) and "claims" in claims:
        claims_hash_doc = claims
    else:
        claims_hash_doc = claims
    claim_hash = claim_tree_hash(claims_hash_doc)
    run_id = "run-local"
    if conn is not None:
        if not claim_revision_id:
            raise VerificationError("claim_revision_required")
        claim_revision_id = str(claim_revision_id)
        baseline_id = str(baseline_id) if baseline_id else None
        spec_revision_id = str(spec_revision_id) if spec_revision_id else None
        run_id = _create_run(
            conn, tenant_id=tenant_id, matter_id=matter_id,
            claim_revision_id=claim_revision_id, spec_revision_id=spec_revision_id,
            baseline_id=baseline_id, drafter_family=drafter_family,
            cost_cap=cost_cap, actor_user_id=actor_user_id, iso_now=iso_now,
        )
        for request in waiver_requests or []:
            request_actor = str(request.get("actorUserId", actor_user_id))
            with conn.transaction():
                set_tenant_context(conn, tenant_id, request_actor, iso_now)
                _one(
                    conn,
                    """SELECT waiver_id, mode, verified_practitioner, authority_action_id
                         FROM patent.record_soft_tier_waiver(%s, %s, %s, %s, %s, %s, %s, %s)""",
                    (run_id, matter_id, request["axis"], request["tier"],
                     str(request.get("jurisdiction", "US")), str(request.get("reason", "")),
                     Jsonb(request.get("details", {})), iso_now),
                )
    waivers = _load_waivers(conn, tenant_id=tenant_id, matter_id=matter_id, run_id=run_id,
                            actor_user_id=actor_user_id, iso_now=iso_now)
    cost_used = 0.0
    work_assembly = deepcopy(assembly)
    work_spec_revision_id = spec_revision_id
    previous_findings = list(initial_findings or [])
    signature_rounds: dict[str, set[int]] = {}
    round_history: list[JsonObject] = []
    last_report: JsonObject | None = None
    final_status = "blocked"
    final_escalation: str | None = None
    rounds_run = 0
    for round_no in range(1, max_rounds + 1):
        rounds_run = round_no
        if cost_used >= cost_cap:
            final_status = "awaiting_human"
            final_escalation = "COST_CAP_EXHAUSTED"
            report = build_review_report(
                run_id=run_id, matter_id=matter_id, round_no=round_no,
                stage="FIX_LOOP", verdict="AWAITING_HUMAN",
                findings=previous_findings,
                escalations=[{"code": "COST_CAP_EXHAUSTED",
                              "message": "Per-run cost cap exhausted before the next round."}],
                judges=[], disagreements=[], waivers=list(waivers.values()),
                evidence_trace_map=build_evidence_trace_map(kg_model, claims_model, work_assembly),
                closed_rounds=round_history,
            )
            last_report = report
            if conn is not None:
                persisted = persist_review_report(
                    conn, tenant_id=tenant_id, matter_id=matter_id, report=report,
                    actor_user_id=actor_user_id, now=iso_now,
                )
                report["reportId"] = persisted["reportId"]
                _update_run(
                    conn, tenant_id=tenant_id, matter_id=matter_id, run_id=run_id,
                    actor_user_id=actor_user_id, iso_now=iso_now,
                    status="awaiting_human", round_no=round_no - 1, cost_used=cost_used,
                    escalation_code=final_escalation, report_id=persisted["reportId"],
                )
            break
        baseline_audit: JsonObject | None = None
        baseline_gate: JsonObject | None = None
        l1_extra: list[JsonObject] = []
        if baseline is not None:
            baseline_gate = evaluate_priority_export_gate(
                baseline=baseline, draft={"claims": _claim_texts(claims_model), "assembly": work_assembly},
                resolution=baseline_resolution,
            )
            baseline_audit = baseline_gate["audit"]
            if baseline_gate["exportBlocked"]:
                l1_extra.append({
                    "ruleId": "AS_FILED_BASELINE", "targetId": "priority_export",
                    "code": "ADDED_MATTER", "severity": "hard_block",
                    "message": "Priority-claiming export is blocked by ADDED_MATTER.",
                })
        l1 = run_layer1(
            kg_model, claims_model, work_assembly, title=title,
            baseline_audit=baseline_audit, extra_findings=l1_extra,
        )
        l2: JsonObject | None = None
        judge_records: list[JsonObject] = []
        disagreements: list[JsonObject] = []
        axis_findings: list[JsonObject] = []
        escalations: list[JsonObject] = []
        if l1["passed"]:
            from .claim_tree import detectability_tag
            claim_list_for_payload = _claim_texts(claims_model)
            detect_claims = []
            for claim in claim_list_for_payload:
                if not claim.get("isIndependent", len(claim.get("parentIds", [])) == 0):
                    continue
                tag = detectability_tag(str(claim.get("text", "")))
                detect_claims.append({
                    "claimId": claim.get("id", ""), "tag": tag,
                    "score": 0.80 if tag != "server_blackbox" else 0.40,
                })
            spec_paragraphs = [
                str(p.get("text", "")).strip()
                for sec in (work_assembly.get("sections") or [])
                for p in (sec.get("paragraphs") or [])
                if str(p.get("text", "")).strip()
            ]
            spec_excerpt = " ".join(spec_paragraphs)[:4000]
            eligible_node_count = len(kg_model.eligible_nodes())
            base_payload: JsonObject = {
                "detectability": {
                    "claims": detect_claims,
                    "specExcerpt": spec_excerpt,
                    "eligibleNodeCount": eligible_node_count,
                },
                "dividedInfringement": {
                    "singleActorClean": True,
                    "dividedActorsCount": 1,
                    "specExcerpt": spec_excerpt,
                },
                "eligibility": {
                    "purelyBusinessMentalMath": False,
                    "practicalApplicationBeyondGeneric": True,
                    "india10_4StepByStep": True,
                    "technicalEffectGrounded": eligible_node_count > 0,
                    "specExcerpt": spec_excerpt,
                    "eligibleNodeCount": eligible_node_count,
                },
                "enablement": {
                    "unmappedFunctionalTermsCount": len(l1["functionalTerms"]["unmapped"]),
                    "criticalUndueExperimentationGaps": 0,
                    "ungroundedMechanismElements": [],
                    "eligibleNodeCount": eligible_node_count,
                    "specExcerpt": spec_excerpt,
                },
                "antiParroting": {
                    "overlapScore": l1["overlap"]["score"],
                    "ungroundedLimitationsCount": 0,
                    "ungroundedAssertionsCount": 0,
                    "epoGoldStandardDerivable": True,
                    "mechanismBeyondClaimText": True,
                    "specExcerpt": spec_excerpt,
                },
            }
            for key, value in (payload_overrides or {}).items():
                if isinstance(value, dict) and isinstance(base_payload.get(key), dict):
                    base_payload[key] = {**base_payload[key], **value}
                else:
                    base_payload[key] = value
            l2 = run_layer2(
                judges, drafter_family=drafter_family,
                payload=base_payload,
            )
            cost_used += judge_cost * max(1, len(judges))
            judge_records = l2.get("judgeRecords", [])
            disagreements = l2.get("disagreements", [])
            axis_findings, axis_escalations, _waived = _expand_axis_findings(
                l2, waivers=waivers, judged_round=round_no,
            )
            escalations.extend(axis_escalations)
            if l2.get("status") == "awaiting_human" and l2.get("escalationCode"):
                escalations.append({"code": l2["escalationCode"],
                                    "message": "Layer 2 verification requires human review."})
        raw_findings = [*l1["findings"], *axis_findings]
        # Waived signatures: explicit persisted waivers mark findings waived.
        waived_signatures: set[str] = set()
        waiver_records: list[JsonObject] = []
        for finding in raw_findings:
            if finding.get("status") == "waived":
                waived_signatures.add(f"{finding['ruleId']}|{finding['targetId']}|{finding['code']}")
                waiver = (waivers.get(finding.get("axis", ""))
                          or waivers.get(str(finding.get("requiresWaiverTier", ""))))
                if waiver:
                    finding["waiverId"] = waiver.get("waiverId")
                    waiver_records.append(waiver)
        findings = update_finding_lifecycle(
            previous_findings, raw_findings, round_no=round_no,
            waived_signatures=waived_signatures, stale_targets=stale_targets,
        )
        for finding in findings:
            if finding["status"] == "open":
                signature_rounds.setdefault(finding["signatureKey"], set()).add(round_no)
        open_findings = [item for item in findings if item["status"] == "open"]
        blocking_findings = [
            item for item in open_findings if item["severity"] in ("hard_block", "soft_block")
        ]
        # Escalation conditions.
        escalation: str | None = None
        escalation_message = ""
        if any(esc.get("code") == "RATIFICATION_REQUIRED" for esc in escalations):
            escalation = "RATIFICATION_REQUIRED"
            escalation_message = "Inventor sign-off/ratification is required."
        elif any(esc.get("code") in ("JUDGE_DISAGREEMENT", "MISSING_JUDGE", "CROSS_FAMILY_VIOLATION",
                                     "RUBRIC_VERSION_MISMATCH", "JUDGE_TEMPERATURE_NONZERO",
                                     "JUDGE_KIND_REQUIRED", "TOO_MANY_JUDGES",
                                     "JUDGE_EVALUATION_INVALID") for esc in escalations):
            escalation = next(esc["code"] for esc in escalations
                              if esc.get("code") not in ("RATIFICATION_REQUIRED",))
            escalation_message = "Layer 2 judge panel requires human review."
        elif blocking_findings and any(len(signature_rounds.get(item["signatureKey"], set())) >= 2
                                       for item in blocking_findings):
            escalation = "RECURRING_BLOCKER"
            escalation_message = "A blocker recurred across 2 verification rounds."
        elif round_no >= max_rounds and (blocking_findings or escalations):
            escalation = "ROUND_CAP_EXHAUSTED"
            escalation_message = "Verification reached the 3-round cap with blockers remaining."
        passed_clean = not blocking_findings and not escalations and escalation is None
        fix_tasks = build_fix_tasks(blocking_findings, round_no=round_no)
        repair_noop = False
        if passed_clean:
            pass
        elif escalation is None and blocking_findings:
            if repair_adapter is None:
                escalation = "NO_PROGRESS"
                escalation_message = "No repair adapter produced a changed revision."
                repair_noop = True
            else:
                if cost_used + repair_cost > cost_cap:
                    escalation = "COST_CAP_EXHAUSTED"
                    escalation_message = "Per-run cost cap exhausted before repair."
                else:
                    cost_used += repair_cost
                    context = {
                        "runId": run_id, "round": round_no,
                        "assembly": deepcopy(work_assembly),
                        "fixTasks": deepcopy(fix_tasks),
                        "editableSlotIds": _editable_slots(fix_tasks),
                        # Frozen claim tree is supplied read-only for context; edits are rejected.
                        "frozenClaims": deepcopy(claims_model),
                        "frozenClaimHash": claim_hash,
                    }
                    try:
                        patch = repair_adapter.repair(context, round_no=round_no)
                    except Exception:
                        escalation = "NO_PROGRESS"
                        escalation_message = "Repair adapter failed to return a usable revision."
                        patch = None
                    if escalation is None:
                        if isinstance(patch, dict) and patch.get("claims") is not None:
                            returned_claims = patch.get("claims")
                            returned_hash = (
                                claim_tree_hash(returned_claims)
                                if isinstance(returned_claims, (dict, list)) else "invalid"
                            )
                            if returned_hash != claim_hash:
                                blocker = {
                                    "ruleId": "FROZEN_CLAIM_MUTATION", "targetId": "claims",
                                    "code": "FROZEN_CLAIM_MUTATION_REJECTED",
                                    "severity": "hard_block",
                                    "message": "Direct model edits to frozen claims are forbidden.",
                                }
                                raw_findings.append(blocker)
                                findings = update_finding_lifecycle(
                                    previous_findings, raw_findings, round_no=round_no,
                                    waived_signatures=waived_signatures, stale_targets=stale_targets,
                                )
                                fix_tasks = build_fix_tasks(
                                    [item for item in findings if item["status"] == "open"
                                     and item["severity"] in ("hard_block", "soft_block")],
                                    round_no=round_no,
                                )
                        edits = patch.get("edits") if isinstance(patch, dict) else None
                        if not isinstance(edits, list) or not edits:
                            repair_noop = True
                        else:
                            try:
                                applied = apply_spec_edit(work_assembly, _plan_from_assembly(work_assembly), edits)
                            except (SlotDraftError, Exception):
                                applied = None
                                repair_noop = True
                            if applied is not None:
                                new_hash = applied["assembly"]["contentHash"]
                                if new_hash == work_assembly.get("contentHash"):
                                    repair_noop = True
                                else:
                                    work_assembly = applied["assembly"]
                                    if conn is not None and claim_revision_id:
                                        persisted_spec = persist_spec_revision(
                                            conn, tenant_id=tenant_id, matter_id=matter_id,
                                            assembly=work_assembly, claim_revision_id=claim_revision_id,
                                            actor_user_id=actor_user_id, now=iso_now,
                                            baseline_id=baseline_id,
                                            parent_spec_revision_id=work_spec_revision_id,
                                            status="draft",
                                        )
                                        work_spec_revision_id = persisted_spec["specRevisionId"]
                        if repair_noop:
                            escalation = "NO_PROGRESS"
                            escalation_message = "Repair produced a no-op revision and was rejected."
        if escalation:
            final_status = "awaiting_human"
            final_escalation = escalation
            escalations.append({"code": escalation, "message": escalation_message})
        elif passed_clean:
            final_status = "passed"
        verdict = "PASS" if (passed_clean and not escalation) else (
            "AWAITING_HUMAN" if escalation else "BLOCKED"
        )
        stage = "LAYER1_CHECKS" if not l1["passed"] else ("AS_FILED_AUDIT" if baseline_gate and baseline_gate.get("exportBlocked") else "LAYER2_JUDGES")
        report = build_review_report(
            run_id=run_id, matter_id=matter_id, round_no=round_no,
            stage=stage, verdict=verdict, findings=findings,
            questions=work_assembly.get("openQuestions", []),
            judges=judge_records, disagreements=disagreements,
            waivers=_dedup_waivers(waiver_records), evidence_trace_map=l1["evidenceTraceMap"],
            fix_tasks=fix_tasks, escalations=escalations,
            as_filed_audit=baseline_audit,
            closed_rounds=round_history,
        )
        report_id: str | None = None
        if conn is not None:
            persisted = persist_review_report(
                conn, tenant_id=tenant_id, matter_id=matter_id, report=report,
                actor_user_id=actor_user_id, now=iso_now,
            )
            report_id = persisted["reportId"]
            report["reportId"] = report_id
            with conn.transaction():
                set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
                conn.execute(
                    """INSERT INTO patent.verification_rounds
                         (run_id, tenant_id, matter_id, round_no, l1_report, l2_report,
                          judge_records, fix_tasks, spec_hash, verdict, created_at)
                       VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                    (run_id, tenant_id, matter_id, round_no, Jsonb(l1),
                     Jsonb(l2) if l2 is not None else None,
                     Jsonb(judge_records), Jsonb(fix_tasks),
                     work_assembly.get("contentHash", sha256(b"{}").hexdigest()),
                     verdict, iso_now),
                )
        round_history.append({
            "round": round_no, "stage": stage, "verdict": verdict,
            "findingCount": len(findings), "reportId": report_id,
            "specHash": work_assembly.get("contentHash"),
        })
        last_report = report
        previous_findings = findings
        if final_status == "passed" or escalation:
            break
    # Persist the final accepted specification revision on a clean pass.
    if conn is not None and final_status == "passed" and claim_revision_id:
        with conn.transaction():
            set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
            existing = _one(
                conn,
                "SELECT spec_revision_id FROM patent.spec_revisions WHERE claim_revision_id=%s AND content_hash=%s LIMIT 1",
                (claim_revision_id, work_assembly.get("contentHash")),
            )
        if existing is None:
            persisted_final = persist_spec_revision(
                conn, tenant_id=tenant_id, matter_id=matter_id,
                assembly=work_assembly, claim_revision_id=claim_revision_id,
                actor_user_id=actor_user_id, now=iso_now, baseline_id=baseline_id,
                parent_spec_revision_id=work_spec_revision_id, status="accepted",
            )
            work_spec_revision_id = persisted_final["specRevisionId"]
    if conn is not None:
        _update_run(
            conn, tenant_id=tenant_id, matter_id=matter_id, run_id=run_id,
            actor_user_id=actor_user_id, iso_now=iso_now,
            status=final_status, round_no=rounds_run, cost_used=cost_used,
            escalation_code=final_escalation,
            report_id=(last_report or {}).get("reportId") if last_report else None,
            spec_revision_id=work_spec_revision_id,
        )
    return {
        "runId": run_id, "status": final_status,
        "escalationCode": final_escalation,
        "rounds": rounds_run,
        "roundHistory": round_history,
        "latestReport": last_report,
        "renderedReport": render_review_report(last_report) if last_report else "",
        "frozenClaimHash": claim_hash,
        "specHash": work_assembly.get("contentHash"),
        "costUsed": cost_used,
        "waivers": _dedup_waivers(list(waivers.values())),
        "assembly": work_assembly,
        "specRevisionId": work_spec_revision_id,
    }


def _editable_slots(fix_tasks: list[JsonObject]) -> list[str]:
    # Claim-scope and format fixes that target claims never permit editing frozen claims.
    return ["background", "drawings", "details", "summary", "abstract"]


def _dedup_waivers(waivers: list[JsonObject]) -> list[JsonObject]:
    seen: dict[str, JsonObject] = {}
    for waiver in waivers:
        key = str(waiver.get("waiverId") or waiver.get("waiver_id") or waiver.get("axis"))
        seen[key] = waiver
    return [seen[key] for key in sorted(seen)]


def _plan_from_assembly(assembly: JsonObject) -> list[JsonObject]:
    return [{
        "slotId": section["slotId"], "kind": section["kind"], "heading": section["heading"],
        "elementIds": section.get("elementIds", []),
        "claimIds": section.get("claimIds", []),
        "evidenceIds": [],
    } for section in assembly.get("sections", [])]
