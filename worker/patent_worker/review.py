"""Revision review: check trace structure, never judge legal or technical sufficiency."""

import re
from collections import defaultdict
from collections.abc import Callable

from .draft import JsonObject, drawing_registry, slot_plan


def _words(text: str) -> str:
    return " ".join(re.findall(r"\w+", text.casefold()))


def _claim_text_check(claims: list[JsonObject]) -> Callable[[str], bool]:
    fragments: set[str] = set()
    whole_claims: dict[str, set[str]] = defaultdict(set)
    for claim in claims:
        body = _words(re.sub(r"^\s*(?:claim\s+)?\d+\s*[.):]?\s*", "", claim["text"], flags=re.I))
        for text in {_words(claim["text"]), body, f"claim {claim['number']} {body}".rstrip()} - {""}:
            whole_claims[text.split(maxsplit=1)[0]].add(f"{text} ")
            fragments.add(f" {text} ")
        fragments.update(f" {_words(element['text'])} " for element in claim["elements"])

    def is_claim_text(text: str) -> bool:
        words = _words(text)
        if not words:
            return False
        padded = f" {words} "
        if any(padded in fragment for fragment in fragments):
            return True
        # Several whole claims pasted together are still only claim text.
        # Match whole claims at word boundaries, not arbitrary individual words:
        # a paraphrase or added wording still requires the owner's review.
        pasted = padded[1:]
        pending = [0]
        visited = {0}
        while pending:
            start = pending.pop()
            first_word = pasted[start:pasted.index(" ", start)]
            for claim in whole_claims.get(first_word, ()):
                if pasted.startswith(claim, start):
                    end = start + len(claim)
                    if end == len(pasted):
                        return True
                    if end not in visited:
                        visited.add(end)
                        pending.append(end)
        return False

    return is_claim_text


def review_report(intake: JsonObject, outline: list[JsonObject] | None,
                  blocks: dict[str, JsonObject], failure: JsonObject | None = None) -> JsonObject:
    claims = intake["claims"]
    is_claim_text = _claim_text_check(claims)
    sources = [{
        "id": source["id"], "locator": source["locator"], "text": source["text"],
        "claimTextOnly": is_claim_text(source["text"]),
        **({"answerTo": source["answerTo"]} if "answerTo" in source else {}),
    } for source in intake["excerpts"] if source["approved"]]
    technical_sources = {source["id"] for source in sources if not source["claimTextOnly"]}
    answer_scopes = {source["id"]: source["answerTo"]["elementId"] for source in sources if source.get("answerTo")}
    findings: list[JsonObject] = []

    def finding(code: str, *, severity: str = "block", **location: str) -> None:
        findings.append({"code": code, "severity": severity, **location})

    if failure:
        findings.append(failure)
    failed_slot = failure.get("slotId") if failure else None
    if outline is None and failed_slot != "outline":
        finding("missing_outline", slotId="outline")

    sections = []
    questions: list[JsonObject] = []
    detail_paragraphs: list[JsonObject] = []
    description_paragraphs: list[JsonObject] = []
    for slot in slot_plan(outline):
        slot_id = slot["slotId"]
        block = blocks.get(slot_id)
        if block is None:
            if failed_slot != slot_id:
                finding("missing_slot", slotId=slot_id)
            sections.append({**slot, "state": "failed" if failed_slot == slot_id else "pending",
                             "paragraphs": [], "questions": []})
            continue
        sections.append({**slot, **block, "state": "questions" if block["questions"] else "accepted"})
        for question in block["questions"]:
            questions.append(question)
            finding("required_gap", slotId=slot_id, elementId=question["elementId"], questionId=question["id"])
        paragraphs = [{**p, "slotId": slot_id} for p in block["paragraphs"]]
        if slot["kind"] == "details":
            detail_paragraphs.extend(paragraphs)
        if slot["kind"] in ("background", "details", "summary", "drawings"):
            description_paragraphs.extend(paragraphs)

    trace = []
    planned_elements = {element_id for topic in (outline or []) for element_id in topic["elementIds"]}
    for claim in claims:
        for element in claim["elements"]:
            if not element["confirmed"]:
                continue
            element_id = element["id"]
            linked = []
            for paragraph in detail_paragraphs:
                if element_id not in paragraph["elementIds"]:
                    continue
                source_ids = [source_id for source_id in paragraph["sourceIds"]
                              if answer_scopes.get(source_id, element_id) == element_id]
                linked.append({"paragraphId": paragraph["id"], "sourceIds": source_ids,
                               "hasTechnicalSource": bool(technical_sources.intersection(source_ids))})
            trace.append({"claimId": claim["id"], "elementId": element_id, "paragraphs": linked})
            if not any(paragraph["hasTechnicalSource"] for paragraph in linked):
                finding("element_without_technical_evidence", elementId=element_id)
            if outline is not None and failure is None and element_id not in planned_elements:
                # The omission has no Details slot; tie it to the actual outline
                # checkpoint and derive an ID from the immutable claim ordering.
                question = {"id": f"outline-q{len(trace):02}", "slotId": "outline", "elementId": element_id,
                            "text": "What component implements this skipped element, and how does it work?"}
                questions.append(question)
                finding("required_gap", slotId="outline", elementId=element_id, questionId=question["id"])

    seen: dict[str, str] = {}
    for paragraph in description_paragraphs:
        text = paragraph["text"]
        location = {"slotId": paragraph["slotId"], "paragraphId": paragraph["id"]}
        if text in seen:
            finding("duplicate_paragraph", severity="warning", relatedParagraphId=seen[text], **location)
        else:
            seen[text] = paragraph["id"]
        if re.search(r"\bclaims?\s+(?:nos?\.?\s*|#\s*)?[\[(]?\s*\d", text, re.I):
            finding("numbered_claim_reference", severity="warning", **location)
        if re.search(r"\b(?:must always|only possible|necessarily|indispensable|best[- ]in[- ]class|revolutionary|world[- ]first)\b", text, re.I):
            finding("potentially_limiting_language", severity="warning", **location)
        for entry in intake.get("glossary", []):
            term = entry["term"]
            if any(match.group() != term for match in re.finditer(rf"(?<!\w){re.escape(term)}(?!\w)", text, re.I)
                   if match.start() > 0 and not text[:match.start()].rstrip().endswith((".", "?", "!"))):
                finding("glossary_spelling", severity="warning", **location)
                break

    outcome = "blocked" if any(item["severity"] == "block" for item in findings) else "structural_pass"
    return {"outcome": outcome, "title": intake["title"], "claims": claims, "sources": sources, "sections": sections,
            "trace": trace, "findings": findings, "questions": questions,
            **({"drawings": list(drawing_registry(intake))} if intake.get("drawings") else {})}
