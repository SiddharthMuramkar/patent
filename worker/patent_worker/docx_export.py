"""Render editable review documents from a frozen revision, with no model access."""

import io
from uuid import UUID
from collections.abc import Sequence

from docx import Document
from docx.text.paragraph import Paragraph
from docx.shared import Inches
from psycopg import Connection

from .draft import JsonObject
from .review import review_report

MAX_DOCX_BYTES = 4 * 1024 * 1024
REVIEW_MARK = "Draft — for review, not for filing"


class ExportBlocked(Exception):
    """The revision cannot be rendered. The message is a fixed finding code."""


def _claim_text(paragraph: Paragraph, text: str) -> None:
    # python-docx converts CR and LF to identical breaks. Preserve literal CRs
    # in text nodes (serialized as XML character references) for exact extraction.
    for index, line in enumerate(text.split("\r")):
        if index:
            paragraph.add_run()._r.add_t("\r")
        if line:
            paragraph.add_run(line)


def render_docx(intake: JsonObject, versions: JsonObject, report: JsonObject,
                drawing_files: Sequence[bytes] = ()) -> bytes:
    """Assemble the accepted review profile; never repair the source."""
    drawings = intake.get("drawings", [])
    expected_renderer = "review-docx-v2" if drawings else "review-docx-v1"
    if versions.get("profile") != "pilot-profile-v1" or versions.get("renderer") != expected_renderer:
        raise ExportBlocked("unsupported_docx_version")
    if len(drawings) != len(drawing_files):
        raise ExportBlocked("invalid_frozen_drawings")
    if report["outcome"] != "structural_pass":
        raise ExportBlocked("draft_structurally_blocked")

    groups = {kind: [] for kind in ("background", "summary", "details", "abstract")}
    for section in report["sections"]:
        groups[section["kind"]].extend(section["paragraphs"])
    labels = {p["id"]: f"[{i:04}]" for i, p in enumerate(groups["details"], 1)}

    figure_labels = {drawing["id"]: drawing["label"] for drawing in drawings}

    def body(paragraph: JsonObject, *, numbered: bool) -> str:
        text = paragraph["text"]
        if numbered:
            text = f"{labels[paragraph['id']]} {text}"
        try:
            references = ", ".join(labels[reference] for reference in paragraph["paragraphRefs"])
        except KeyError:
            raise ExportBlocked("invalid_paragraph_reference") from None
        try:
            figures = ", ".join(figure_labels[reference] for reference in paragraph.get("figureIds", []))
        except KeyError:
            raise ExportBlocked("invalid_figure_reference") from None
        links = "; ".join(label for label in (references, figures) if label)
        return f"{text} (See {links}.)" if links else text

    document = Document()
    try:
        document.add_heading(intake["title"], 0)
        document.add_paragraph(REVIEW_MARK).runs[0].bold = True
        for kind, heading in (("background", "Background"), ("summary", "Summary"), ("details", "Detailed Description")):
            if kind == "details" and drawings:
                document.add_heading("Brief Description of Drawings", 1)
                for drawing in drawings:
                    document.add_paragraph(f"{drawing['label']} — {drawing['description']}")
            document.add_heading(heading, 1)
            for paragraph in groups[kind]:
                document.add_paragraph(body(paragraph, numbered=kind == "details"))
        document.add_heading("Claims", 1)
        for claim in intake["claims"]:
            _claim_text(document.add_paragraph(), claim["text"])
        document.add_heading("Abstract", 1)
        for paragraph in groups["abstract"]:
            document.add_paragraph(body(paragraph, numbered=False))
        if drawings:
            document.add_heading("Drawings", 1).paragraph_format.page_break_before = True
            for index, (drawing, image) in enumerate(zip(drawings, drawing_files, strict=True)):
                caption = document.add_paragraph(drawing["label"], style="Caption")
                if index:
                    caption.paragraph_format.page_break_before = True
                caption.paragraph_format.keep_with_next = True
                width, height = drawing["width"], drawing["height"]
                scale = min(6.0 / width, 7.5 / height)
                try:
                    shape = document.add_picture(io.BytesIO(image), width=Inches(width * scale),
                                                 height=Inches(height * scale))
                    shape._inline.docPr.set("descr", drawing["description"])
                except Exception:
                    raise ExportBlocked("invalid_frozen_drawings") from None
    except ValueError:
        # XML cannot represent some characters. Do not silently remove them.
        raise ExportBlocked("invalid_docx_text") from None

    buffer = io.BytesIO()
    try:
        document.save(buffer)
    except (OSError, ValueError):
        raise ExportBlocked("docx_render_failed") from None
    contents = buffer.getvalue()
    if len(contents) > MAX_DOCX_BYTES:
        raise ExportBlocked("docx_too_large")
    return contents



def render_saved_docx(conn: Connection[JsonObject], project_id: str, revision_id: UUID | str) -> bytes:
    """Offline replay against a trusted local snapshot, not an HTTP operation."""
    frozen = conn.execute(
        """
        SELECT r.intake, r.versions, r.drawing_files, d.outline, d.blocks
          FROM patent.revisions r JOIN patent.jobs j ON j.revision_id = r.id
          JOIN patent.drafts d ON d.job_id = j.id
         WHERE r.project_id = %s AND r.id = %s AND j.status = 'succeeded'
        """,
        (project_id, revision_id),
    ).fetchone()
    if frozen is None:
        raise ExportBlocked("revision_not_exportable")
    report = review_report(frozen["intake"], frozen["outline"], frozen["blocks"])
    return render_docx(frozen["intake"], frozen["versions"], report, frozen["drawing_files"])
