"""Local drafting contract. Model output is untrusted; code owns every section and ID."""

import re
from dataclasses import dataclass
from typing import Annotated, Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

type JsonObject = dict[str, Any]
PROMPT_V1 = "grounded-draft-v1"
PROMPT_V2 = "grounded-draft-v2"
WIRE_SCHEMA_V1 = "grounded-outline-slot-v1"
type SlotKind = Literal["background", "details", "summary", "abstract"]
type Id = Annotated[str, StringConstraints(min_length=1, max_length=72)]
type Ids = Annotated[list[Id], Field(max_length=24)]
type ParagraphLinks = Annotated[list[Id], Field(max_length=8)]
type ShortText = Annotated[str, StringConstraints(min_length=1, max_length=160)]
type ParagraphText = Annotated[str, StringConstraints(min_length=1, max_length=1600)]
type QuestionText = Annotated[str, StringConstraints(min_length=1, max_length=600)]


class ModelOutput(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", revalidate_instances="always",
                              hide_input_in_errors=True)


class Topic(ModelOutput):
    name: ShortText
    element_ids: Ids
    source_ids: Ids


class Outline(ModelOutput):
    topics: Annotated[list[Topic], Field(min_length=1, max_length=24)]


class Paragraph(ModelOutput):
    text: ParagraphText
    element_ids: ParagraphLinks
    source_ids: ParagraphLinks
    paragraph_refs: ParagraphLinks
    figure_ids: ParagraphLinks


class Question(ModelOutput):
    element_id: Id
    text: QuestionText


class SlotBlock(ModelOutput):
    slot_id: Id
    paragraphs: Annotated[list[Paragraph], Field(max_length=8)]
    questions: Annotated[list[Question], Field(max_length=8)]


@dataclass(frozen=True)
class OutlineContext:
    claims: tuple[JsonObject, ...]
    sources: tuple[JsonObject, ...]
    glossary: tuple[JsonObject, ...]
    drawings: tuple[JsonObject, ...] = ()


@dataclass(frozen=True)
class SlotContext:
    slot_id: str
    kind: SlotKind
    topic: str
    element_ids: tuple[str, ...]
    source_ids: tuple[str, ...]
    claims: tuple[JsonObject, ...]
    sources: tuple[JsonObject, ...]
    glossary: tuple[JsonObject, ...]
    continuity: tuple[JsonObject, ...]
    description: tuple[JsonObject, ...]
    drawings: tuple[JsonObject, ...] = ()


class DraftAdapter(Protocol):
    """Only this boundary can generate; slots receive scoped context, never the intake snapshot."""

    def outline(self, context: OutlineContext, *, retry: bool) -> object: ...
    def slot(self, context: SlotContext, *, retry: bool) -> object: ...


class InvalidDraft(ValueError):
    """A completed but invalid response. Carries a fixed, safe finding code."""

    CODES = frozenset({
        "malformed_content", "raw_reference", "empty_topic", "unknown_element",
        "unknown_source", "wrong_slot", "malformed_block", "invalid_paragraph_reference",
        "missing_links", "malformed_outline", "invalid_figure_reference",
    })

    def __init__(self, code: str, *, paragraph_id: str | None = None):
        self.paragraph_id = paragraph_id
        super().__init__(code if code in self.CODES else "malformed_block")


_FIXED_HEADINGS = {
    "title", "background", "summary", "brief description of drawings",
    "detailed description", "claims", "abstract",
}
_RAW_REFERENCE = re.compile(
    r"\bfig(?:ure)?s?\b|\b(?:paragraphs?|paras?|pars?)\b\s*\.?\s*"
    r"(?:nos?\.?\s*|#\s*)?[\[({]?\s*(?:\d|[ivxlcdm]{2,8}\b|[a-z]\b)"
    r"|\b(?:previous|preceding|following|above|below) paragraphs?\b"
    r"|\[\s*\d{4,}\s*\]|¶|\b(?:background|details-\d+|summary|abstract)-p\d+\b", re.IGNORECASE,
)
_NON_INLINE = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff]")


def _inline(text: str, drawings: tuple[JsonObject, ...] = (), *, strict_labels: bool = False) -> None:
    if (not text.strip() or _NON_INLINE.search(text) or text.lstrip().startswith("#")
            or text.strip().rstrip(":").casefold() in _FIXED_HEADINGS):
        raise InvalidDraft("malformed_content")
    if _RAW_REFERENCE.search(text):
        raise InvalidDraft("raw_reference")
    for drawing in drawings:
        raw_id = rf"(?<!\w){re.escape(drawing['id'])}(?!\w)"
        supplied_label = drawing["label"].strip()
        label = re.escape(supplied_label)
        raw_label = rf"\b(?:see|(?:shown|presented|depicted|illustrated) in)\s+(?:the\s+)?{label}(?!\w)"
        if strict_labels:
            label = r"\s+".join(re.escape(word) for word in supplied_label.split())
            bounded = rf"(?<!\w){label}(?!\w)"
            # Registry labels such as "Layout A" and "View 2" are identifiers.
            # Ordinary labels such as "tray edge" only count in drawing-reference phrasing.
            if len(supplied_label.split()) > 1 and re.search(r"\d|\b[A-Z]\b", supplied_label):
                raw_label += rf"|{bounded}"
            raw_label += rf"|{bounded}\s+(?:illustrates|depicts|shows|presents)\b"
        if re.search(rf"{raw_id}|{raw_label}", text, re.I):
            raise InvalidDraft("raw_reference")


def _links(ids: list[str], allowed: set[str], *, code: str) -> None:
    if len(ids) != len(set(ids)) or not set(ids) <= allowed:
        raise InvalidDraft(code)


def _element_ids(claims: tuple[JsonObject, ...]) -> set[str]:
    return {element["id"] for claim in claims for element in claim["elements"]}


def drawing_registry(intake: JsonObject) -> tuple[JsonObject, ...]:
    # Do not expose dimensions, MIME, file bytes, or any arbitrary metadata.
    return tuple({key: drawing[key] for key in ("id", "label", "description")}
                 for drawing in intake.get("drawings", []))


def outline_context(intake: JsonObject) -> OutlineContext:
    claims = tuple(
        {**claim, "elements": [element for element in claim["elements"] if element["confirmed"]]}
        for claim in intake["claims"]
    )
    return OutlineContext(claims, tuple(excerpt for excerpt in intake["excerpts"] if excerpt["approved"]),
                          tuple(intake.get("glossary", [])), drawing_registry(intake))


def accepted_outline(raw: object, context: OutlineContext, *, strict_labels: bool = False) -> list[JsonObject]:
    outline = Outline.model_validate(raw)
    element_ids = _element_ids(context.claims)
    source_ids = {source["id"] for source in context.sources}
    for topic in outline.topics:
        _inline(topic.name, context.drawings, strict_labels=strict_labels)
        if not topic.element_ids:
            raise InvalidDraft("empty_topic")
        _links(topic.element_ids, element_ids, code="unknown_element")
        _links(topic.source_ids, source_ids, code="unknown_source")
    return [
        {"slotId": f"details-{i:02}", "kind": "details", "heading": topic.name,
         "elementIds": topic.element_ids, "sourceIds": topic.source_ids}
        for i, topic in enumerate(outline.topics, 1)
    ]


def slot_plan(outline: list[JsonObject] | None) -> list[JsonObject]:
    topics = outline or []
    background = next((topic for topic in topics if topic["sourceIds"]), topics[0] if topics else {})
    return [
        {"slotId": "background", "kind": "background", "heading": "Background",
         "elementIds": background.get("elementIds", []), "sourceIds": background.get("sourceIds", [])},
        *topics,
        {"slotId": "summary", "kind": "summary", "heading": "Summary", "elementIds": [], "sourceIds": []},
        {"slotId": "abstract", "kind": "abstract", "heading": "Abstract", "elementIds": [], "sourceIds": []},
    ]


def _glossary(context: OutlineContext, content: list[str]) -> tuple[JsonObject, ...]:
    words = " ".join(content).casefold()
    return tuple(entry for entry in context.glossary if entry["term"].casefold() in words)


def slot_context(slot: JsonObject, context: OutlineContext, description: list[JsonObject], *,
                 scope_answers: bool = False) -> SlotContext:
    if slot["kind"] in ("summary", "abstract"):
        # No claim text or excerpt text: derive only from the accepted Detailed Description.
        return SlotContext(slot["slotId"], slot["kind"], slot["heading"],
                           tuple(dict.fromkeys(e for p in description for e in p["elementIds"])),
                           tuple(dict.fromkeys(s for p in description for s in p["sourceIds"])),
                           (), (), _glossary(context, [p["text"] for p in description]), (), tuple(description))
    element_ids = tuple(slot["elementIds"])
    source_ids = tuple(slot["sourceIds"])
    relevant = {claim["id"] for claim in context.claims
                if any(element["id"] in element_ids for element in claim["elements"])}
    # Explicit ancestors describe the relevant dependency, not evidence.
    for claim in reversed(context.claims):
        if claim["id"] in relevant:
            relevant.update(claim["parentIds"])
    claims = tuple(
        {**claim, "elements": [e for e in claim["elements"] if e["id"] in element_ids]}
        for claim in context.claims if claim["id"] in relevant
    )
    sources = tuple(source for source in context.sources if source["id"] in source_ids and (
        not scope_answers or not source.get("answerTo") or source["answerTo"]["elementId"] in element_ids
    ))
    if scope_answers:
        source_ids = tuple(source["id"] for source in sources)
    continuity = tuple(
        paragraph for paragraph in description
        if set(element_ids).intersection(paragraph["elementIds"])
        or set(source_ids).intersection(paragraph["sourceIds"])
    )[-6:]
    # Supply only glossary terms appearing in the bounded slot context.
    glossary = _glossary(context, [slot["heading"], *(c["text"] for c in claims),
                                   *(s["text"] for s in sources), *(p["text"] for p in continuity)])
    scope = _terms(" ".join(
        [element["text"] for claim in claims for element in claim["elements"]] +
        [source["text"] for source in sources]
    ))
    drawings = tuple(drawing for drawing in context.drawings
                     if scope.intersection(_terms(drawing["description"])))
    return SlotContext(slot["slotId"], slot["kind"], slot["heading"], element_ids, source_ids,
                       claims, sources, glossary, continuity, (), drawings)


def accepted_block(raw: object, context: SlotContext, *, registry: tuple[JsonObject, ...] = (),
                   strict_labels: bool = False, answer_scopes: dict[str, str] | None = None) -> JsonObject:
    block = SlotBlock.model_validate(raw)
    if block.slot_id != context.slot_id:
        raise InvalidDraft("wrong_slot")
    if bool(block.paragraphs) == bool(block.questions):
        raise InvalidDraft("malformed_block")

    paragraphs = []
    element_ids = set(context.element_ids)
    source_ids = set(context.source_ids)
    references = {paragraph["id"] for paragraph in (*context.description, *context.continuity)}
    figure_ids = {drawing["id"] for drawing in context.drawings}
    figure_ids.update(ref for paragraph in context.description for ref in paragraph.get("figureIds", []))
    for i, paragraph in enumerate(block.paragraphs, 1):
        paragraph_id = f"{context.slot_id}-p{i:02}"
        try:
            _inline(paragraph.text, registry, strict_labels=strict_labels)
            _links(paragraph.figure_ids, figure_ids, code="invalid_figure_reference")
        except InvalidDraft as error:
            raise InvalidDraft(str(error), paragraph_id=paragraph_id) from None
        _links(paragraph.element_ids, element_ids, code="unknown_element")
        _links(paragraph.source_ids, source_ids, code="unknown_source")
        _links(paragraph.paragraph_refs, references, code="invalid_paragraph_reference")
        if not paragraph.source_ids or (context.kind == "details" and not paragraph.element_ids):
            raise InvalidDraft("missing_links")
        if answer_scopes and paragraph.element_ids and any(
            source_id in answer_scopes and set(paragraph.element_ids) != {answer_scopes[source_id]}
            for source_id in paragraph.source_ids
        ):
            raise InvalidDraft("missing_links", paragraph_id=paragraph_id)
        if context.description:
            # Derived output cannot combine an element with a source not linked to it in the description.
            for element_id in paragraph.element_ids:
                known_sources = {source_id for described in context.description
                                 if element_id in described["elementIds"] for source_id in described["sourceIds"]}
                if not set(paragraph.source_ids).intersection(known_sources):
                    raise InvalidDraft("missing_links")
        paragraphs.append({
            "id": paragraph_id, "text": paragraph.text,
            "sourceIds": paragraph.source_ids, "elementIds": paragraph.element_ids,
            "paragraphRefs": paragraph.paragraph_refs,
            **({"figureIds": paragraph.figure_ids} if paragraph.figure_ids else {}),
        })
    questions = []
    for i, question in enumerate(block.questions, 1):
        _inline(question.text, registry, strict_labels=strict_labels)
        if question.element_id not in element_ids:
            raise InvalidDraft("unknown_element")
        questions.append({"id": f"{context.slot_id}-q{i:02}", "slotId": context.slot_id,
                          "elementId": question.element_id, "text": question.text})
    return {"paragraphs": paragraphs, "questions": questions}


_FILLER = {"the", "a", "an", "and", "of", "for", "to", "with", "in", "by", "is"}


def _terms(text: str) -> set[str]:
    return {word.removesuffix("s") for word in re.findall(r"\w+", text.casefold()) if word not in _FILLER}


class ScriptedAdapter:
    """No-network synthetic adapter. Uses excerpt text, not invented technical prose."""

    def outline(self, context: OutlineContext, *, retry: bool) -> object:
        topics: list[JsonObject] = []
        for claim in context.claims:
            for element in claim["elements"]:
                terms = _terms(element["text"])
                answers = [source["id"] for source in context.sources
                           if source.get("answerTo", {}).get("elementId") == element["id"]]
                scores = [(len(terms & _terms(source["text"])), source["id"])
                          for source in context.sources if not source.get("answerTo")]
                best = max((score for score, _ in scores), default=0)
                matches = [source_id for score, source_id in scores if best > 0 and score == best]
                topics.append({
                    "name": f"Technical topic {len(topics) + 1}",
                    "element_ids": [element["id"]],
                    "source_ids": answers[-1:] or (matches if len(matches) == 1 else []),
                })
        return {"topics": topics}

    def slot(self, context: SlotContext, *, retry: bool) -> object:
        if context.kind in ("summary", "abstract"):
            if context.description:
                first = context.description[0]
                return {"slot_id": context.slot_id, "questions": [], "paragraphs": [{
                    "text": first["text"], "element_ids": first["elementIds"], "source_ids": first["sourceIds"],
                    "paragraph_refs": [], "figure_ids": first.get("figureIds", []),
                }]}
        elif context.sources:
            excerpt = context.sources[0]
            return {"slot_id": context.slot_id, "questions": [], "paragraphs": [{
                "text": "This review describes the fictional subject in the supplied notes."
                if context.kind == "background" else " ".join(excerpt["text"].split()),
                "element_ids": list(context.element_ids) if context.kind == "details" else [],
                "source_ids": [excerpt["id"]], "paragraph_refs": [], "figure_ids": [],
            }]}
        return {"slot_id": context.slot_id, "paragraphs": [], "questions": [
            {"element_id": element_id, "text": "What component implements this element, and how does it work?"}
            for element_id in context.element_ids
        ]}
