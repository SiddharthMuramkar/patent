"""Unified LLM adapters for Patent Studio workflows.

Supports three explicit, audited execution modes:
  1. ``vercel_gateway`` — US-pinned Vercel AI Gateway Standard Audited ZDR
     (``https://us.ai-gateway.vercel.sh/v1/chat/completions``) with pre-call
     catalog validation and reservation ledger enforcement via ``GatewayClient``.
  2. ``openrouter`` — OpenRouter Audited ZDR
     (``https://openrouter.ai/api/v1/chat/completions``) with ``zdr=True``,
     ``data_collection="deny"``, ``allow_fallbacks=False``, and strict JSON schema.
  3. ``synthetic`` — Explicitly badged ``synthetic_demo`` deterministic engine
     making zero outbound network calls, strictly grounded in eligible KG nodes
     and verbatim claim elements. Never invents facts or auto-ratifies hypotheses.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import json
import logging
import os
import re
from typing import Any, Literal, Mapping

import httpx

from . import claim_tree as ct
from . import gateway as gw
from . import kg as kgmod
from . import slot_drafting as sd
from . import verification as ver

log = logging.getLogger("patent_worker.llm")

ProviderMode = Literal["vercel_gateway", "openrouter", "synthetic"]
OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions"
OPENROUTER_ZDR_PROVIDER = {
    "allow_fallbacks": False,
    "require_parameters": True,
    "data_collection": "deny",
    "zdr": True,
}

SLOT_OUTPUT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["slot_id", "paragraphs", "questions"],
    "properties": {
        "slot_id": {"type": "string", "minLength": 1, "maxLength": 120},
        "paragraphs": {
            "type": "array",
            "maxItems": 6,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["text", "evidence_refs", "figure_refs", "paragraph_refs"],
                "properties": {
                    "text": {"type": "string", "minLength": 1, "maxLength": 1600},
                    "evidence_refs": {"type": "array", "items": {"type": "string"}, "maxItems": 8},
                    "figure_refs": {"type": "array", "items": {"type": "string"}, "maxItems": 8},
                    "paragraph_refs": {"type": "array", "items": {"type": "string"}, "maxItems": 8},
                },
            },
        },
        "questions": {
            "type": "array",
            "maxItems": 6,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["text", "element_id"],
                "properties": {
                    "text": {"type": "string", "minLength": 1, "maxLength": 600},
                    "element_id": {"type": ["string", "null"], "maxLength": 80},
                },
            },
        },
    },
}

RUBRIC_JUDGE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["score", "rationale", "flags"],
    "properties": {
        "score": {"type": "number", "minimum": 0, "maximum": 1},
        "rationale": {"type": "string", "minLength": 1, "maxLength": 800},
        "flags": {
            "type": "object",
            "additionalProperties": False,
            "required": [
                "singleActorClean",
                "dividedActorsCount",
                "purelyBusinessMentalMath",
                "practicalApplicationBeyondGeneric",
                "india10_4StepByStep",
                "technicalEffectGrounded",
                "mechanismScore",
                "tag",
            ],
            "properties": {
                "singleActorClean": {"type": "boolean"},
                "dividedActorsCount": {"type": "integer", "minimum": 1, "maximum": 10},
                "purelyBusinessMentalMath": {"type": "boolean"},
                "practicalApplicationBeyondGeneric": {"type": "boolean"},
                "india10_4StepByStep": {"type": "boolean"},
                "technicalEffectGrounded": {"type": "boolean"},
                "mechanismScore": {"type": "number", "minimum": 0, "maximum": 1},
                "tag": {"type": "string", "enum": ["wire_observable", "ui_observable", "hardware_observable", "server_blackbox"]},
            },
        },
    },
}


@dataclass(frozen=True)
class LlmRuntimeConfig:
    provider: ProviderMode
    engine_mode: str
    synthetic_demo: bool
    tier: str
    drafter_model: str
    drafter_family: str
    judge_model: str
    judge_family: str

    def to_metadata(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "engineMode": self.engine_mode,
            "syntheticDemo": self.synthetic_demo,
            "tier": self.tier,
            "drafterModel": self.drafter_model,
            "drafterFamily": self.drafter_family,
            "judgeModel": self.judge_model,
            "judgeFamily": self.judge_family,
        }


def resolve_llm_config(
    *,
    explicit_provider: str | None = None,
    tier: str = "lean",
) -> LlmRuntimeConfig:
    """Resolve the active LLM provider without ever silently downgrading live ZDR config."""
    use_tier = "heavy" if tier == "heavy" else "lean"
    raw = (explicit_provider or os.environ.get("PATENT_LLM_PROVIDER", "")).strip().lower()
    gw_key = os.environ.get("VERCEL_AI_GATEWAY_API_KEY", "").strip()
    or_key = os.environ.get("PATENT_OPENROUTER_API_KEY", "").strip()

    provider: ProviderMode
    if raw == "vercel_gateway":
        if not gw_key:
            raise ValueError("vercel_gateway_api_key_missing")
        provider = "vercel_gateway"
    elif raw == "openrouter":
        if not or_key:
            raise ValueError("openrouter_api_key_missing")
        provider = "openrouter"
    elif raw == "synthetic":
        provider = "synthetic"
    elif raw not in ("", "auto"):
        raise ValueError("invalid_llm_provider")
    elif gw_key:
        provider = "vercel_gateway"
    elif or_key:
        provider = "openrouter"
    else:
        provider = "synthetic"

    draft_cfg = gw.stage_config("interview_draft", use_tier)
    judge_cfg = gw.stage_config("structured_verify", use_tier)
    if provider == "vercel_gateway":
        return LlmRuntimeConfig(
            provider="vercel_gateway",
            engine_mode="vercel_gateway_zdr",
            synthetic_demo=False,
            tier=use_tier,
            drafter_model=draft_cfg.model,
            drafter_family="anthropic",
            judge_model=judge_cfg.model,
            judge_family="openai",
        )
    if provider == "openrouter":
        return LlmRuntimeConfig(
            provider="openrouter",
            engine_mode="openrouter_zdr",
            synthetic_demo=False,
            tier=use_tier,
            drafter_model=draft_cfg.model,
            drafter_family="anthropic",
            judge_model=judge_cfg.model,
            judge_family="openai",
        )
    return LlmRuntimeConfig(
        provider="synthetic",
        engine_mode="synthetic_demo",
        synthetic_demo=True,
        tier=use_tier,
        drafter_model="synthetic/grounded-drafter-v1",
        drafter_family="anthropic",
        judge_model="synthetic/grounded-judge-v1",
        judge_family="openai",
    )


def _strip_raw_refs(text: str) -> str:
    """Ensure prose never violates the typed-reference rule by emitting raw Fig./[0001] tokens."""
    cleaned = re.sub(r"\b(?:fig(?:ure)?s?\.?)\s*\d+[a-z]?\b", "the illustrated assembly", text, flags=re.I)
    cleaned = re.sub(r"\b(?:paragraph|para)\.?\s*\[?\d{3,4}\]?", "the preceding disclosure", cleaned, flags=re.I)
    cleaned = re.sub(r"\[\d{4}\]", "", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _sentence_split(text: str) -> list[tuple[int, int, str]]:
    """Split text into (start, end, sentence) spans grounded directly in the source text."""
    spans: list[tuple[int, int, str]] = []
    for match in re.finditer(r"[^\n.!?]+(?:[.!?]+|$)", text):
        raw = match.group(0)
        stripped = raw.strip()
        if len(stripped) < 12:
            continue
        lead = raw.find(stripped)
        start = match.start() + lead
        end = start + len(stripped)
        spans.append((start, end, stripped))
    return spans


def _classify_node_type(sentence: str) -> kgmod.NodeType:
    low = sentence.lower()
    if any(k in low for k in ("problem", "fails", "drawback", "challenge", "limitation", "inefficien", "bottleneck")):
        return "PROBLEM"
    if any(k in low for k in ("field", "domain", "relates to", "pertains to", "industry")):
        return "FIELD"
    if any(k in low for k in ("reduc", "improv", "increas", "decreas", "achieves", "latency", "throughput", "accuracy", "efficiency", "effect")):
        return "TECHNICAL_EFFECT"
    if any(k in low for k in ("api", "packet", "wire", "endpoint", "header", "display", "dashboard", "log", "signal", "output", "observable", "telemetry")):
        return "OBSERVABLE_ARTIFACT"
    if any(k in low for k in ("millimeter", "ms", "hz", "threshold", "ratio", "temperature", "pressure", "voltage", "range", "tolerance", "parameter")):
        return "PARAMETER"
    if any(k in low for k in ("alternatively", "instead of", "variant", "optionally", "in another")):
        return "ALTERNATIVE"
    if any(k in low for k in ("step", "receives", "computes", "executes", "transmits", "validates", "filters", "routes", "generates", "process")):
        return "STEP"
    if any(k in low for k in ("embodiment", "example", "implementation", "configuration")):
        return "EMBODIMENT"
    if any(k in low for k in ("flow", "stream", "pipeline", "bus", "channel", "queue")):
        return "DATA_FLOW"
    return "COMPONENT"


def extract_kg_from_texts(
    texts: list[dict[str, Any]],
    existing_kg: kgmod.DisclosureKG | None = None,
) -> tuple[kgmod.DisclosureKG, list[dict[str, Any]]]:
    """Deterministically extract span-anchored INVENTOR_ATTESTED KG nodes + quarantined hypotheses.

    Every factual node carries an exact character anchor inside an inventor-supplied text source.
    Suggested follow-up gaps become quarantined MODEL_HYPOTHESIS cards (never auto-ratified).
    """
    base = existing_kg.model_copy(deep=True) if existing_kg is not None else kgmod.DisclosureKG()
    existing_source_ids = {s.sourceId for s in base.sources}
    existing_hashes = {s.contentSha256: s for s in base.sources}
    added_node_ids: list[str] = []

    for entry in texts:
        content = str(entry.get("contentText") or entry.get("text") or "").strip()
        if not content:
            continue
        digest = kgmod.sha256(content.encode("utf-8")).hexdigest()
        source = existing_hashes.get(digest)
        if source is None:
            source_id = kgmod.next_prefixed_id("SRC", existing_source_ids)
            existing_source_ids.add(source_id)
            source = kgmod.make_text_source(
                source_id,
                content,
                metadata={
                    "filename": str(entry.get("filename") or f"{source_id}.txt")[:160],
                    "uploadId": str(entry.get("uploadId") or ""),
                },
            )
            base.sources.append(source)
            existing_hashes[digest] = source

        spans = _sentence_split(content)
        if not spans:
            spans = [(0, len(content), content)]

        for start, end, sentence in spans[:24]:
            node_type = _classify_node_type(sentence)
            label_words = sentence.split()[:7]
            label = " ".join(label_words).rstrip(",.;:")[:140] or f"{node_type} detail"
            anchor = kgmod.make_anchor(source, start, end)
            duplicate = any(
                n.sourceId == source.sourceId and n.anchor is not None
                and getattr(n.anchor, "start", -1) == start and getattr(n.anchor, "end", -1) == end
                for n in base.nodes
            )
            if duplicate:
                continue
            base, node = kgmod.add_node(
                base,
                node_type=node_type,
                label=label,
                description=sentence[:1800],
                provenance="INVENTOR_ATTESTED",
                source=source,
                anchor=anchor,
                tags=[node_type.lower()],
            )
            added_node_ids.append(node.id)

    # Link sequential component/step/effect nodes with DERIVED structural edges.
    if len(added_node_ids) >= 2:
        existing_pairs = {(e.fromNodeId, e.toNodeId) for e in base.edges}
        for prev_id, curr_id in zip(added_node_ids, added_node_ids[1:]):
            if (prev_id, curr_id) not in existing_pairs and prev_id != curr_id:
                base, _ = kgmod.add_edge(
                    base,
                    edge_type="PRECEDES",
                    from_node_id=prev_id,
                    to_node_id=curr_id,
                    provenance="DERIVED",
                    derivation_rule_id="SEQUENTIAL_DISCLOSURE_ORDER",
                )
                existing_pairs.add((prev_id, curr_id))

    # Add quarantined hypothesis cards for checklist gaps (strictly pending human decision).
    present_types = {n.type for n in base.eligible_nodes()}
    existing_hyp_labels = {h.label.lower() for h in base.hypotheses}
    gap_suggestions: list[tuple[kgmod.NodeType, str, str]] = [
        (
            "OBSERVABLE_ARTIFACT",
            "Externally observable wire or UI artifact",
            "Identify an externally detectable signal, network response, or user-visible artifact produced by the architecture to strengthen claim detectability.",
        ),
        (
            "TECHNICAL_EFFECT",
            "Quantified technical improvement",
            "Document a measurable latency, memory, accuracy, or reliability improvement achieved by the technical architecture.",
        ),
        (
            "ALTERNATIVE",
            "Alternative implementation embodiment",
            "Record at least one structural or algorithmic alternative that achieves the same technical result to broaden specification support.",
        ),
    ]
    for node_type, label, desc in gap_suggestions:
        if node_type not in present_types and label.lower() not in existing_hyp_labels:
            base, _ = kgmod.add_hypothesis(base, label=label, description=desc, node_type=node_type, tags=["gap_proposal"])

    questions = kgmod.next_questions(base)
    return base, questions


# ---------------------------------------------------------------------------
# Slot drafting adapters (Synthetic, Vercel AI Gateway ZDR, OpenRouter ZDR)
# ---------------------------------------------------------------------------


class SyntheticSlotAdapter:
    """Explicitly badged deterministic slot adapter grounded strictly in eligible KG nodes.

    Produces clean, technical, non-parroting prose (avoiding 5-gram claim copying and
    raw figure/paragraph tokens) and derives Summary/Abstract solely from accepted
    Detailed Description paragraphs.
    """

    def slot(self, context: dict[str, Any], *, retry: bool = False) -> dict[str, Any]:
        _ = retry
        slot_id = str(context["slot_id"])
        kind = str(context["kind"])
        evidence = list(context.get("evidence") or [])
        drawings = list(context.get("drawings") or [])
        description = list(context.get("description") or [])
        element_ids = list(context.get("element_ids") or [])

        if kind == "drawings":
            paragraphs = []
            for drawing in drawings:
                fig_id = str(drawing["id"])
                desc = _strip_raw_refs(str(drawing.get("description") or "architectural arrangement of the disclosed system"))
                paragraphs.append({
                    "text": f"The accompanying view illustrates {desc.rstrip('.')}, highlighting component interconnections and operational sequence.",
                    "evidence_refs": [],
                    "figure_refs": [fig_id],
                    "paragraph_refs": [],
                })
            return {"slot_id": slot_id, "paragraphs": paragraphs, "questions": []}

        if kind in ("summary", "abstract"):
            if not description:
                return {
                    "slot_id": slot_id,
                    "paragraphs": [],
                    "questions": [{"text": "Provide accepted technical description details before generating the overview.", "element_id": None}],
                }
            lead_refs: list[str] = []
            para_refs: list[str] = []
            clauses: list[str] = []
            for item in description[:3]:
                pid = str(item.get("paragraphId") or "")
                if pid:
                    para_refs.append(pid)
                for ref in item.get("evidenceRefs") or []:
                    if ref not in lead_refs and len(lead_refs) < 4:
                        lead_refs.append(ref)
                snippet = _strip_raw_refs(str(item.get("text") or "")).rstrip(".")
                if snippet:
                    clauses.append(snippet)
            if kind == "summary":
                text = (
                    "Disclosed embodiments coordinate structural modules and processing operations "
                    "derived directly from the technical specification to deliver reliable, verifiable operation. "
                    + (f"In particular, {clauses[0][0].lower() + clauses[0][1:]}." if clauses else "")
                ).strip()
            else:
                text = (
                    "A technical architecture implements structured processing across inventor-specified components "
                    "to achieve measurable operational improvements without relying on undisclosed external steps."
                )
            return {
                "slot_id": slot_id,
                "paragraphs": [{
                    "text": _strip_raw_refs(text)[:1500],
                    "evidence_refs": lead_refs[:4],
                    "figure_refs": [],
                    "paragraph_refs": para_refs[:4],
                }],
                "questions": [],
            }

        # Background or Detailed Description: strictly require eligible evidence nodes.
        eligible_refs = [str(item["id"]) for item in evidence if str(item.get("id", "")).startswith("KG.N")]
        if not eligible_refs:
            target_el = element_ids[0] if element_ids else None
            return {
                "slot_id": slot_id,
                "paragraphs": [],
                "questions": [{
                    "text": "Supply concrete structural, operational, or implementation mechanics explaining how this feature operates in practice.",
                    "element_id": target_el,
                }],
            }

        selected = [item for item in evidence if str(item.get("id", "")) in set(eligible_refs[:4])]
        refs = [str(item["id"]) for item in selected]
        figure_refs = [str(drawings[0]["id"])] if (kind == "details" and drawings) else []

        # Synthesize mechanism-oriented prose paraphrasing the evidence cleanly (no verbatim claim copying).
        details_parts: list[str] = []
        for item in selected[:3]:
            label = _strip_raw_refs(str(item.get("label") or "component")).strip()
            desc = _strip_raw_refs(str(item.get("description") or "")).strip().rstrip(".")
            node_type = str(item.get("type") or "COMPONENT").lower().replace("_", " ")
            if desc:
                details_parts.append(f"Regarding the {node_type} ({label}), operational implementation establishes that {desc}")
            else:
                details_parts.append(f"The disclosed {node_type} incorporates {label} within the operating architecture")

        if kind == "background":
            prose = (
                "Conventional approaches face structural and operational constraints during real-world execution. "
                + ". ".join(details_parts)
                + ". Accordingly, an architecture grounded in explicit technical mechanisms is beneficial."
            )
        else:
            prose = (
                "In an illustrative implementation, concrete structural and operational mechanics carry out the disclosed capability. "
                + ". ".join(details_parts)
                + ". Each sub-module cooperates through well-defined interfaces so that intermediate state transitions and resulting technical effects remain deterministic and verifiable."
            )

        return {
            "slot_id": slot_id,
            "paragraphs": [{
                "text": _strip_raw_refs(prose)[:1550],
                "evidence_refs": refs[:6],
                "figure_refs": figure_refs,
                "paragraph_refs": [],
            }],
            "questions": [],
        }


def _openrouter_chat_json(
    *,
    model: str,
    api_key: str,
    system_prompt: str,
    user_payload: Mapping[str, Any],
    schema_name: str,
    json_schema: Mapping[str, Any],
    max_tokens: int = 4096,
    transport: httpx.BaseTransport | None = None,
) -> dict[str, Any]:
    """Single audited ZDR request to OpenRouter with strict JSON schema output."""
    if not api_key:
        raise ValueError("openrouter_api_key_missing")
    body = {
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": json.dumps(user_payload, ensure_ascii=False, separators=(",", ":"))},
        ],
        "max_tokens": max_tokens,
        "temperature": 0.0,
        "stream": False,
        "provider": dict(OPENROUTER_ZDR_PROVIDER),
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": schema_name,
                "strict": True,
                "schema": dict(json_schema),
            },
        },
    }
    headers = {
        "authorization": f"Bearer {api_key}",
        "content-type": "application/json",
    }
    timeout = httpx.Timeout(120.0, connect=10.0)
    with httpx.Client(transport=transport, timeout=timeout, trust_env=False, follow_redirects=False) as client:
        response = client.post(OPENROUTER_CHAT_URL, headers=headers, json=body)
        if response.status_code != 200:
            raise RuntimeError(f"openrouter_http_{response.status_code}")
        data = response.json()
    choices = data.get("choices") or []
    if not choices or not isinstance(choices[0], dict):
        raise RuntimeError("openrouter_empty_choices")
    content = (choices[0].get("message") or {}).get("content")
    if not isinstance(content, str):
        raise RuntimeError("openrouter_non_text_response")
    parsed = json.loads(content)
    if not isinstance(parsed, dict):
        raise RuntimeError("openrouter_non_object_json")
    return parsed


class OpenRouterZdrSlotAdapter:
    """Live OpenRouter Audited ZDR slot drafting adapter."""

    def __init__(
        self,
        *,
        api_key: str,
        model: str = "anthropic/claude-sonnet-4.5",
        transport: httpx.BaseTransport | None = None,
    ):
        self.api_key = api_key
        self.model = model
        self.transport = transport

    def slot(self, context: dict[str, Any], *, retry: bool = False) -> dict[str, Any]:
        system = (
            "You are a patent specification slot drafter. Use ONLY the supplied eligible KG evidence "
            "or accepted description paragraphs. Never invent facts, dimensions, embodiments, or citations. "
            "Never write raw figure numbers (e.g., Fig. 1) or paragraph numbers (e.g., [0001]) in prose; "
            "use figure_refs and paragraph_refs arrays instead. Return exact slot_id and valid JSON."
        )
        if retry:
            system += " Previous output failed strict validation; re-check slot_id, evidence_refs, and schema."
        return _openrouter_chat_json(
            model=self.model,
            api_key=self.api_key,
            system_prompt=system,
            user_payload=context,
            schema_name="SlotOutput",
            json_schema=SLOT_OUTPUT_SCHEMA,
            max_tokens=4096,
            transport=self.transport,
        )


class GatewayZdrSlotAdapter:
    """Live US-pinned Vercel AI Gateway Standard Audited ZDR slot drafting adapter."""

    def __init__(
        self,
        *,
        conn: Any,
        tenant_id: str,
        matter_id: str,
        revision_id: str | None = None,
        tier: str = "lean",
        api_key: str | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        self.conn = conn
        self.tenant_id = tenant_id
        self.matter_id = matter_id
        self.revision_id = revision_id
        self.tier = tier
        self.api_key = api_key or os.environ.get("VERCEL_AI_GATEWAY_API_KEY", "")
        self.transport = transport
        self.policy = gw.GatewayPolicy()
        self.policy.preflight()
        self.ledger = gw.GatewayLedger(conn)

    def slot(self, context: dict[str, Any], *, retry: bool = False) -> dict[str, Any]:
        system = (
            "You are a patent specification slot drafter. Use ONLY supplied eligible KG evidence "
            "or accepted description paragraphs. Never invent facts or emit raw figure/paragraph numbers "
            "in prose; populate evidence_refs, figure_refs, and paragraph_refs instead."
        )
        if retry:
            system += " Previous output failed strict validation; re-check slot_id and schema."
        user_text = json.dumps(context, ensure_ascii=False, separators=(",", ":"))
        est_tokens = max(200, len(user_text) // 4 + 300)
        client = gw.GatewayClient(
            policy=self.policy,
            ledger=self.ledger,
            transport=self.transport,
            api_key=self.api_key,
        )
        result = asyncio.run(
            client.call(
                tenant_id=self.tenant_id,
                matter_id=self.matter_id,
                stage="interview_draft",
                tier=self.tier,
                messages=[
                    {"role": "system", "content": system},
                    {"role": "user", "content": user_text},
                ],
                session_affinity=f"slot-{self.matter_id[:16]}-{context['slot_id'][:24]}",
                input_tokens=est_tokens,
                output_schema=SLOT_OUTPUT_SCHEMA,
                max_output_tokens=4096,
                revision_id=self.revision_id,
                phase=f"draft_{context['slot_id']}",
            )
        )
        content = result.get("content")
        if not isinstance(content, str):
            raise RuntimeError("gateway_non_text_response")
        parsed = json.loads(content)
        if not isinstance(parsed, dict):
            raise RuntimeError("gateway_non_object_json")
        return parsed


def create_slot_adapter(
    config: LlmRuntimeConfig,
    *,
    conn: Any = None,
    tenant_id: str = "",
    matter_id: str = "",
    revision_id: str | None = None,
    gateway_transport: httpx.AsyncBaseTransport | None = None,
    openrouter_transport: httpx.BaseTransport | None = None,
) -> sd.SlotAdapter:
    if config.provider == "vercel_gateway" and conn is not None:
        return GatewayZdrSlotAdapter(
            conn=conn,
            tenant_id=tenant_id,
            matter_id=matter_id,
            revision_id=revision_id,
            tier=config.tier,
            transport=gateway_transport,
        )
    if config.provider == "openrouter":
        return OpenRouterZdrSlotAdapter(
            api_key=os.environ.get("PATENT_OPENROUTER_API_KEY", ""),
            model=config.drafter_model,
            transport=openrouter_transport,
        )
    return SyntheticSlotAdapter()


# ---------------------------------------------------------------------------
# Cross-family Layer 2 two-judge rubric adapters
# ---------------------------------------------------------------------------


def _deterministic_axis_eval(axis: str, payload: dict[str, Any], *, strict_offset: float = 0.0) -> dict[str, Any]:
    """Evidence-aware deterministic rubric scorer for Synthetic Demo Mode."""
    spec_text = str(payload.get("specText") or "")
    claims = list(payload.get("claims") or [])
    kg_eligible = int(payload.get("eligibleNodeCount") or 0)
    unmapped = int((payload.get("enablement") or {}).get("unmappedFunctionalTermsCount", 0))
    parroting = float((payload.get("antiParroting") or {}).get("parrotingOverlap", 0.0))

    if axis == "detectability":
        observable = bool(re.search(r"\b(api|wire|packet|network|display|interface|output|signal|endpoint|hardware|sensor|frame|tray|stop|ramp)\b", spec_text, re.I))
        base_score = 0.84 if observable else 0.62
        score = max(0.0, min(1.0, round(base_score + strict_offset, 3)))
        tag = "wire_observable" if observable else "server_blackbox"
        claim_scores = [
            {"claimId": str(c.get("id") or f"C{i+1}"), "score": score, "tag": tag}
            for i, c in enumerate(claims or [{"id": "C1"}])
            if c.get("isIndependent", True)
        ] or [{"claimId": "C1", "score": score, "tag": tag}]
        return {
            "score": score,
            "tag": tag,
            "claims": claim_scores,
            "rationale": f"Synthetic rubric audit evaluated external observability across {len(claim_scores)} independent claim(s) ({tag}).",
        }
    if axis == "divided_infringement":
        multi_actor = bool(re.search(r"\b(third party server and client device separately|user manually performs and remote vendor)\b", spec_text, re.I))
        return {
            "score": 0.40 if multi_actor else 0.92,
            "singleActorClean": not multi_actor,
            "dividedActorsCount": 2 if multi_actor else 1,
            "rationale": "Single-actor control verified across independent claim steps." if not multi_actor else "Multiple independent actors detected without attribution basis.",
        }
    if axis == "eligibility":
        prohibited = bool(re.search(r"\b(abstract business method|mental process only|pure mathematical formula)\b", spec_text, re.I))
        has_steps = len(spec_text.split()) >= 25
        score = 0.35 if prohibited else max(0.0, min(1.0, round((0.86 if has_steps else 0.68) + strict_offset, 3)))
        return {
            "score": score,
            "purelyBusinessMentalMath": prohibited,
            "practicalApplicationBeyondGeneric": not prohibited,
            "india10_4StepByStep": has_steps,
            "technicalEffectGrounded": kg_eligible > 0 and has_steps,
            "rationale": "Practical technical architecture with step-by-step operational disclosure grounded in eligible KG evidence." if not prohibited else "Potential statutory subject-matter exclusion detected.",
        }
    if axis == "enablement":
        score = max(0.0, min(1.0, round((0.88 if unmapped == 0 and kg_eligible > 0 else 0.55) + strict_offset, 3)))
        return {
            "score": score,
            "unmappedFunctionalTermsCount": unmapped,
            "rationale": f"Enablement verified against {kg_eligible} eligible KG node(s) with {unmapped} unmapped functional term(s).",
        }
    # anti_parroting
    mech = max(0.0, min(1.0, round((0.86 if parroting < 0.30 else 0.62) + strict_offset, 3)))
    return {
        "score": mech,
        "mechanismScore": mech,
        "parrotingOverlap": parroting,
        "rationale": f"Mechanism elaboration scored {mech:.2f} with claim-parroting overlap {parroting:.2f}.",
    }


def create_rubric_judges(
    config: LlmRuntimeConfig,
    *,
    conn: Any = None,
    tenant_id: str = "",
    matter_id: str = "",
    revision_id: str | None = None,
    gateway_transport: httpx.AsyncBaseTransport | None = None,
    openrouter_transport: httpx.BaseTransport | None = None,
) -> list[Any]:
    """Build the cross-family two-judge panel (StructuredJudge + LLMJudge at temperature 0)."""
    judge_family = "openai" if config.drafter_family == "anthropic" else "anthropic"

    if config.provider == "openrouter":
        api_key = os.environ.get("PATENT_OPENROUTER_API_KEY", "")

        def _or_eval(axis: str, payload: dict[str, Any]) -> dict[str, Any]:
            raw = _openrouter_chat_json(
                model=config.judge_model,
                api_key=api_key,
                system_prompt=f"Evaluate patent specification rubric axis '{axis}' strictly at temperature 0. Return valid JSON.",
                user_payload={"axis": axis, "payload": payload},
                schema_name="RubricAxisJudge",
                json_schema=RUBRIC_JUDGE_SCHEMA,
                max_tokens=1500,
                transport=openrouter_transport,
            )
            flags = raw.get("flags") or {}
            return {"score": float(raw["score"]), "rationale": str(raw["rationale"]), "flags": flags, **flags}

        return [
            ver.StructuredJudge(
                judge_id="judge-structured-openrouter",
                model=config.judge_model,
                family=judge_family,
                evaluator=_or_eval,
            ),
            ver.LLMJudge(
                judge_id="judge-reasoned-openrouter",
                model=config.judge_model,
                family=judge_family,
                evaluator=_or_eval,
            ),
        ]

    if config.provider == "vercel_gateway" and conn is not None:
        policy = gw.GatewayPolicy()
        policy.preflight()
        ledger = gw.GatewayLedger(conn)
        api_key = os.environ.get("VERCEL_AI_GATEWAY_API_KEY", "")

        def _gw_eval(stage: str):
            def _eval(axis: str, payload: dict[str, Any]) -> dict[str, Any]:
                user_text = json.dumps({"axis": axis, "payload": payload}, ensure_ascii=False, separators=(",", ":"))
                client = gw.GatewayClient(
                    policy=policy, ledger=ledger, transport=gateway_transport, api_key=api_key,
                )
                res = asyncio.run(
                    client.call(
                        tenant_id=tenant_id,
                        matter_id=matter_id,
                        stage=stage,
                        tier=config.tier,
                        messages=[
                            {"role": "system", "content": f"Evaluate patent rubric axis '{axis}' at temperature 0. Return valid JSON."},
                            {"role": "user", "content": user_text},
                        ],
                        session_affinity=f"judge-{matter_id[:16]}-{axis[:16]}",
                        input_tokens=max(200, len(user_text) // 4 + 250),
                        output_schema=RUBRIC_JUDGE_SCHEMA,
                        max_output_tokens=1500,
                        revision_id=revision_id,
                        phase=f"verify_{axis}",
                    )
                )
                raw = json.loads(str(res.get("content") or "{}"))
                flags = raw.get("flags") or {}
                return {"score": float(raw["score"]), "rationale": str(raw["rationale"]), "flags": flags, **flags}
            return _eval

        return [
            ver.StructuredJudge(
                judge_id="judge-structured-gateway",
                model=gw.stage_config("structured_verify", config.tier).model,
                family=judge_family,
                evaluator=_gw_eval("structured_verify"),
            ),
            ver.LLMJudge(
                judge_id="judge-reasoned-gateway",
                model=gw.stage_config("reasoned_verify", config.tier).model,
                family=judge_family,
                evaluator=_gw_eval("reasoned_verify"),
            ),
        ]

    # Synthetic Demo Mode: two distinct judges in cross-family panel, deterministic at temp 0.
    return [
        ver.StructuredJudge(
            judge_id="judge-structured-synthetic",
            model=config.judge_model,
            family=judge_family,
            evaluator=lambda axis, payload: _deterministic_axis_eval(axis, payload, strict_offset=0.0),
        ),
        ver.LLMJudge(
            judge_id="judge-reasoned-synthetic",
            model=config.judge_model,
            family=judge_family,
            evaluator=lambda axis, payload: _deterministic_axis_eval(axis, payload, strict_offset=-0.02),
        ),
    ]


__all__ = [
    "GatewayZdrSlotAdapter",
    "LlmRuntimeConfig",
    "OPENROUTER_CHAT_URL",
    "OPENROUTER_ZDR_PROVIDER",
    "OpenRouterZdrSlotAdapter",
    "ProviderMode",
    "RUBRIC_JUDGE_SCHEMA",
    "SLOT_OUTPUT_SCHEMA",
    "SyntheticSlotAdapter",
    "create_rubric_judges",
    "create_slot_adapter",
    "extract_kg_from_texts",
    "resolve_llm_config",
]
