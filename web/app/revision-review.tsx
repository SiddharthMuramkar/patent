import type { DraftReport } from "../src/draft-review";
import { DraftQuestionFollowUp, useEvidenceFollowUps, WeakSourceFollowUp } from "./evidence-follow-up";

const findingText: Record<string, string> = {
  malformed_outline: "The outline did not match the required structure.",
  empty_topic: "The topic did not identify an applicable claim element.",
  wrong_slot: "The response did not belong to the requested draft slot.",
  malformed_block: "The response was not a valid paragraph or question block.",
  malformed_content: "The response tried to use text that does not fit this section.",
  unknown_element: "The response used an element not confirmed for this slot.",
  unknown_source: "The response used a source not approved for this slot.",
  missing_links: "The paragraph is missing the required element or source links.",
  raw_reference: "The response spelled out a reference instead of using a linked paragraph or drawing ID.",
  invalid_figure_reference: "The response referred to a drawing not available to this section.",
  invalid_frozen_drawings: "Frozen drawing files could not be rendered. No file was saved for this revision.",
  invalid_paragraph_reference: "The response referred to an unavailable paragraph.",
  missing_outline: "The outline is missing.",
  missing_slot: "This required slot does not have accepted prose.",
  required_gap: "A factual question is unanswered.",
  element_without_technical_evidence: "No Detailed Description paragraph links this element to evidence beyond claim text.",
  duplicate_paragraph: "This paragraph repeats another paragraph exactly.",
  numbered_claim_reference: "Review this reference to a numbered claim in the description.",
  potentially_limiting_language: "Review this potentially limiting or promotional language.",
  glossary_spelling: "Review this apparent difference from the glossary.",
  inference_approval_required: "This run needs an active route approval and synthetic project opt-in before it can send.",
  inference_unavailable: "The approved route did not complete this step. Accepted work is saved. Resume after the route is available.",
  inference_context_limit: "This step exceeded the inference size limit. Submit a revised intake with shorter relevant excerpts.",
  scripted_adapter_failed: "The scripted worker did not finish this slot.",
  unsupported_scripted_input: "This revision uses an unsupported drafting version.",
  docx_too_large: "This DOCX exceeds 4 MiB. No file was saved for this revision.",
  invalid_docx_text: "Some text cannot be represented in DOCX without changing it. Compare the source before submitting a correction.",
  docx_render_failed: "The DOCX could not be created. No file was saved for this revision.",
  unsupported_docx_version: "This revision uses a DOCX renderer or profile that is no longer available.",
};

const sectionState = {
  accepted: "Accepted for review",
  failed: "Failed local validation",
  questions: "Waiting for an inventor answer",
  pending: "Not drafted",
};

export function RevisionReview({ report, evidenceUrl }: { report: DraftReport; evidenceUrl?: string }) {
  const evidence = useEvidenceFollowUps(evidenceUrl);
  const workflow = evidenceUrl && evidence.items
    ? { endpoint: evidenceUrl, items: evidence.items, onSaved: evidence.refresh }
    : null;
  const paragraphSlots = new Map(report.sections.flatMap(({ slotId, paragraphs }) =>
    paragraphs.map(({ id }) => [id, slotId] as const)));
  const drawings = new Map(report.drawings?.map((drawing) => [drawing.id, drawing]));
  return (
    <section className="pilot-progress pilot-review" aria-labelledby="pilot-review-title">
      <h2 id="pilot-review-title">Draft review</h2>
      <p><strong>{report.title}</strong></p>
      <p>
        <strong>{report.outcome === "structural_pass" ? "Structural checks passed." : "Draft blocked."}</strong>
        {" "}Check the excerpts against the draft yourself. Matching links do not prove technical support or legal sufficiency.
      </p>

      <h3>Findings</h3>
      {report.findings.length ? (
        <ul>{report.findings.map((finding, index) => (
          <li key={index}>
            <strong>{finding.severity === "block" ? "Blocking" : "Warning"}: </strong>
            {findingText[finding.code] ?? "Review this finding."}
            {finding.slotId && <> Slot: <code>{finding.slotId}</code>.</>}
            {finding.elementId && <> Element: <code>{finding.elementId}</code>.</>}
            {finding.paragraphId && <> Paragraph: {paragraphSlots.has(finding.paragraphId)
              ? <a href={`#paragraph-${finding.paragraphId}`}>{finding.paragraphId}</a>
              : <code>{finding.paragraphId}</code>}.</>}
            {finding.relatedParagraphId && <> Matches <a href={`#paragraph-${finding.relatedParagraphId}`}>{finding.relatedParagraphId}</a>.</>}
          </li>
        ))}</ul>
      ) : <p>No structural findings.</p>}

      <h3>Inventor questions</h3>
      {evidenceUrl && (
        <div role="status">
          {evidence.loadError ? "Could not load evidence follow-ups. " : !workflow ? "Loading evidence follow-ups…" : null}
          {evidence.loadError && <button type="button" onClick={evidence.refresh}>Try again</button>}
        </div>
      )}
      {report.questions.length ? (
        <ul>{report.questions.map((question) => (
          <li key={question.id}>
            <code>{question.elementId}</code> in <code>{question.slotId}</code>: {question.text}
            {workflow && <DraftQuestionFollowUp {...workflow} questionId={question.id} />}
          </li>
        ))}</ul>
      ) : <p>No worker-generated questions. Flag a weak source below to add your own.</p>}

      <h3>Element → paragraph → source</h3>
      <ul>{report.trace.map(({ claimId, elementId, paragraphs }) => (
        <li key={elementId}>
          <a href={`#claim-${encodeURIComponent(claimId)}`}>{claimId}</a> / <strong>{elementId}</strong>
          {paragraphs.length ? (
            <ul>{paragraphs.map(({ paragraphId, sourceIds, hasTechnicalSource }) => (
              <li key={paragraphId}>
                <a href={`#paragraph-${paragraphId}`}>{paragraphId}</a>
                {!hasTechnicalSource && <> — no qualifying evidence</>}
                <ul>{sourceIds.map((id) => {
                  const source = report.sources.find((entry) => entry.id === id);
                  const slotId = paragraphSlots.get(paragraphId);
                  return (
                    <li key={id}>
                      <a href={`#source-${encodeURIComponent(id)}`}>{id} — {source?.locator}</a>
                      {workflow && slotId && <WeakSourceFollowUp {...workflow} target={{ elementId, paragraphId, slotId, sourceId: id }} />}
                    </li>
                  );
                })}</ul>
              </li>
            ))}</ul>
          ) : <p>No accepted Detailed Description paragraph.</p>}
        </li>
      ))}</ul>

      <h3>Drafting order</h3>
      {report.sections.map((section) => (
        <section key={section.slotId} aria-labelledby={`slot-${section.slotId}`}>
          <h4 id={`slot-${section.slotId}`}>{section.kind === "details" ? "Detailed Description: " : ""}{section.heading}</h4>
          <p className="pilot-hint"><code>{section.slotId}</code> · {sectionState[section.state]}</p>
          {section.paragraphs.map((paragraph) => (
            <div key={paragraph.id} id={`paragraph-${paragraph.id}`}>
              <p className="pilot-span"><code>{paragraph.id}</code> — {paragraph.text}</p>
              {paragraph.figureIds?.length ? (
                <p>Drawings: {paragraph.figureIds.map((id, index) => (
                  <span key={id}>{index > 0 ? ", " : ""}<a href={`#drawing-${id}`}>{drawings.get(id)?.label ?? id}</a></span>
                ))}</p>
              ) : null}
              {paragraph.paragraphRefs.length > 0 && (
                <p>References: {paragraph.paragraphRefs.map((id, index) => (
                  <span key={id}>{index > 0 ? ", " : ""}<a href={`#paragraph-${id}`}>{id}</a></span>
                ))}</p>
              )}
            </div>
          ))}
        </section>
      ))}

      {report.drawings?.length ? (
        <>
          <h3>Supplied drawings</h3>
          <ol>{report.drawings.map((drawing) => (
            <li key={drawing.id} id={`drawing-${drawing.id}`}>
              <strong>{drawing.label}</strong> · <code>{drawing.id}</code>
              <p className="pilot-span">{drawing.description}</p>
            </li>
          ))}</ol>
        </>
      ) : null}
      <h3>Verbatim claims</h3>
      {report.claims.map((claim) => (
        <section key={claim.id} aria-labelledby={`claim-${claim.id}`}>
          <h4 id={`claim-${claim.id}`}>Claim {claim.number} · <code>{claim.id}</code></h4>
          <p className="pilot-span">{claim.text}</p>
        </section>
      ))}

      <h3>Approved excerpts</h3>
      {report.sources.map((source) => (
        <section key={source.id} aria-labelledby={`source-${source.id}`}>
          <h4 id={`source-${source.id}`}><code>{source.id}</code> · {source.locator}</h4>
          <p className="pilot-span">{source.text}</p>
          {source.answerTo && (
            <p>Approved for <code>{source.answerTo.elementId}</code> in <code>{source.answerTo.slotId}</code>.{" "}
              <a href={`?job=${encodeURIComponent(source.answerTo.jobId)}#evidence-question-${encodeURIComponent(source.answerTo.questionId)}`}>
                See original inventor question
              </a>
            </p>
          )}
          {source.claimTextOnly && <p className="pilot-hint">This excerpt reproduces claim text and does not qualify as separate evidence.</p>}
        </section>
      ))}
    </section>
  );
}
