"use client";

import { useState, useSyncExternalStore } from "react";
import styles from "./pilot.module.css";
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
  inference_context_limit: "This step exceeded the live drafting limit of 48 KiB per request. Shorten the relevant excerpts or split the work, then submit a new intake; this revision cannot resume.",
  inference_profile_unavailable: "The worker is not configured for this revision’s frozen drafting profile. Restore that profile before resuming.",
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

function subscribeToHash(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

function getHash() {
  return window.location.hash;
}

function emptyHash() {
  return "";
}

export function RevisionReview({ report, evidenceUrl }: { report: DraftReport; evidenceUrl?: string }) {
  const evidence = useEvidenceFollowUps(evidenceUrl);
  const workflow = evidenceUrl && evidence.items
    ? { endpoint: evidenceUrl, items: evidence.items, onSaved: evidence.refresh }
    : null;
  const paragraphSlots = new Map(report.sections.flatMap(({ slotId, paragraphs }) =>
    paragraphs.map(({ id }) => [id, slotId] as const)));
  const [choice, setChoice] = useState<{ elementId: string; paragraphId?: string } | null>(null);
  const hash = useSyncExternalStore(subscribeToHash, getHash, emptyHash);
  const followUpInLink = evidence.items?.find(({ id }) => hash === `#evidence-question-${encodeURIComponent(id)}`);
  const active = choice ?? followUpInLink;
  const trace = report.trace.find(({ elementId }) => elementId === active?.elementId) ?? report.trace[0];
  const paragraph = trace?.paragraphs.find(({ paragraphId }) => paragraphId === active?.paragraphId) ?? trace?.paragraphs[0];
  const sources = new Map(report.sources.map((source) => [source.id, source]));
  const drawings = new Map(report.drawings?.map((drawing) => [drawing.id, drawing]));
  const claim = report.claims.find(({ id }) => id === trace?.claimId);
  const element = claim?.elements.find(({ id }) => id === trace?.elementId);
  const highlighted = new Set(trace?.paragraphs.map(({ paragraphId }) => paragraphId));
  const blocked = report.outcome === "blocked";
  const findings = [...report.findings].sort((a, b) => Number(b.severity === "block") - Number(a.severity === "block"));

  return (
    <section className={styles.review} aria-labelledby="pilot-review-title">
      <header className={styles.reportHead}>
        <div>
          <p className={styles.eyebrow}>02 / Review desk</p>
          <h2 id="pilot-review-title">{report.title}</h2>
        </div>
        <span className={styles.statusStamp} data-tone={blocked ? "blocked" : "success"}>
          {blocked ? "Draft blocked" : "Structural checks passed"}
        </span>
      </header>
      <p className={styles.reviewNote}>Read the excerpts beside the draft. A match links the evidence; it does not establish technical support or legal sufficiency.</p>

      <section className={styles.findings} aria-labelledby="findings-title" data-blocked={blocked}>
        <div>
          <p className={styles.eyebrow}>Review notes</p>
          <h3 id="findings-title">Findings</h3>
        </div>
        {findings.length ? (
          <ul className={styles.findingList}>{findings.map((finding, index) => (
            <li key={index}>
              <p><strong>{finding.severity === "block" ? "Blocking" : "Warning"}: </strong>
                {findingText[finding.code] ?? "Review this finding."}</p>
              <p className={styles.recordMeta}>
                {finding.slotId && <>Slot <code>{finding.slotId}</code> </>}
                {finding.elementId && <>Element <code>{finding.elementId}</code> </>}
                {finding.paragraphId && <>Paragraph {paragraphSlots.has(finding.paragraphId)
                  ? <a href={`#paragraph-${encodeURIComponent(finding.paragraphId)}`}>{finding.paragraphId}</a>
                  : <code>{finding.paragraphId}</code>} </>}
                {finding.relatedParagraphId && <>Matches {paragraphSlots.has(finding.relatedParagraphId)
                  ? <a href={`#paragraph-${encodeURIComponent(finding.relatedParagraphId)}`}>{finding.relatedParagraphId}</a>
                  : <code>{finding.relatedParagraphId}</code>}</>}
              </p>
            </li>
          ))}</ul>
        ) : <p>No structural findings.</p>}
        <h4>Inventor questions</h4>
        {evidenceUrl && (
          <>
            <p role="status" className={styles.helper}>
              {evidence.loadError ? "Could not load evidence follow-ups." : !workflow ? "Loading evidence follow-ups…" : null}
            </p>
            {evidence.loadError && <button type="button" onClick={evidence.refresh}>Try again</button>}
          </>
        )}
        {report.questions.length ? (
          <ul className={styles.findingList}>{report.questions.map((question) => (
            <li key={question.id}>
              <p>{question.text}</p>
              <p className={styles.recordMeta}><code>{question.elementId}</code> / <code>{question.slotId}</code></p>
              {workflow && <DraftQuestionFollowUp {...workflow} questionId={question.id} />}
            </li>
          ))}</ul>
        ) : <p>{workflow ? "No worker-generated questions. Flag a weak source in the evidence trail to add one." : "No inventor questions."}</p>}
      </section>

      <div className={styles.reviewGrid}>
        <section className={styles.inspector} aria-labelledby="trail-title">
          <p className={styles.eyebrow}>Evidence trail</p>
          <h3 id="trail-title">Element → paragraph → source</h3>
          <p className={styles.helper}>Select a claim element to see where and how the draft is supported.</p>
          {report.trace.length > 0 && <ul className={styles.elementList} aria-label="Claim elements">
            {report.trace.map((entry) => (
              <li key={entry.elementId}>
                <button type="button" aria-pressed={trace?.elementId === entry.elementId} aria-controls="evidence-detail"
                  onClick={() => setChoice({ elementId: entry.elementId })}>
                  <code>{entry.elementId}</code>
                  <span>{entry.paragraphs.length} {entry.paragraphs.length === 1 ? "paragraph" : "paragraphs"}</span>
                </button>
              </li>
            ))}
          </ul>}

          {trace ? <div id="evidence-detail" role="region" aria-label="Selected evidence" className={styles.evidenceDetail}>
            <p className={styles.eyebrow}>01 / Claim element</p>
            {element && <p className={styles.verbatim}>{element.text}</p>}
            <a href={`#claim-${encodeURIComponent(trace.claimId)}`}>Read claim {claim?.number ?? trace.claimId}</a>
            <p className={styles.eyebrow}>02 / Draft passage</p>
            {paragraph ? <>
              <div className={styles.paragraphs} aria-label="Linked paragraphs" role="group">
                {trace.paragraphs.map((entry) => (
                  <button key={entry.paragraphId} type="button" aria-pressed={paragraph.paragraphId === entry.paragraphId}
                    onClick={() => setChoice({ elementId: trace.elementId, paragraphId: entry.paragraphId })}>
                    {entry.paragraphId}
                  </button>
                ))}
              </div>
              <a href={`#paragraph-${encodeURIComponent(paragraph.paragraphId)}`}>Go to selected draft paragraph</a>
              <p className={styles.eyebrow}>03 / Approved source</p>
              {!paragraph.hasTechnicalSource && <p className={styles.warningText}>No qualifying technical evidence.</p>}
              {paragraph.sourceIds.length ? paragraph.sourceIds.map((id) => {
                const source = sources.get(id);
                const slotId = paragraphSlots.get(paragraph.paragraphId);
                return source ? (
                  <div key={`${trace.elementId}:${paragraph.paragraphId}:${id}`}>
                    <blockquote className={styles.evidenceQuote}>
                      <p><code>{id}</code> · {source.locator}</p>
                      <p className={styles.verbatim}>{source.text}</p>
                    </blockquote>
                    {workflow && slotId && <WeakSourceFollowUp {...workflow}
                      target={{ elementId: trace.elementId, paragraphId: paragraph.paragraphId, slotId, sourceId: id }} />}
                  </div>
                ) : <p key={id}>Source <code>{id}</code> is unavailable.</p>;
              }) : <p>No approved excerpts were linked.</p>}
            </> : <p>No accepted Detailed Description paragraph.</p>}
          </div> : <p>No claim elements to trace in this revision.</p>}
        </section>

        <article className={styles.document} aria-labelledby="draft-text-title">
          <header className={styles.documentHeader}>
            <p className={styles.eyebrow}>Patent specification · Review copy</p>
            <h3 id="draft-text-title">Draft text</h3>
            <p className={styles.helper}>Draft — for review, not for filing.</p>
          </header>
          {report.sections.map((section) => (
            <section className={styles.documentSection} key={section.slotId} aria-labelledby={`slot-${section.slotId}`}>
              <p className={styles.recordMeta}><code>{section.slotId}</code> · {sectionState[section.state]}</p>
              <h4 id={`slot-${section.slotId}`}>{section.kind === "details" ? "Detailed Description: " : ""}{section.heading}</h4>
              {section.paragraphs.map((item) => (
                <div className={styles.documentParagraph} key={item.id} id={`paragraph-${item.id}`}
                  tabIndex={-1} data-highlighted={highlighted.has(item.id)} data-selected={paragraph?.paragraphId === item.id}>
                  <code>{item.id}</code>
                  <p className={styles.verbatim}>{item.text}</p>
                  {item.figureIds?.length ? (
                    <p className={styles.recordMeta}>Drawings: {item.figureIds.map((id, index) => {
                      const drawing = drawings.get(id);
                      return <span key={id}>{index > 0 ? ", " : ""}{drawing
                        ? <a href={`#drawing-${encodeURIComponent(id)}`}>{drawing.label}</a>
                        : <code>{id}</code>}</span>;
                    })}</p>
                  ) : null}
                  {item.paragraphRefs.length > 0 && (
                    <p className={styles.recordMeta}>References: {item.paragraphRefs.map((id, index) => (
                      <span key={id}>{index > 0 ? ", " : ""}<a href={`#paragraph-${encodeURIComponent(id)}`}>{id}</a></span>
                    ))}</p>
                  )}
                </div>
              ))}
            </section>
          ))}
          {report.drawings?.length ? (
            <section className={styles.documentSection} aria-labelledby="supplied-drawings">
              <h4 id="supplied-drawings">Supplied drawings</h4>
              <p className={styles.helper}>The approved files are included in this revision’s DOCX when export is available.</p>
              <ol className={styles.figureList}>
                {report.drawings.map((drawing) => (
                  <li key={drawing.id} id={`drawing-${drawing.id}`} tabIndex={-1}>
                    <p className={styles.eyebrow}>Figure register / {drawing.id}</p>
                    <h5>{drawing.label}</h5>
                    <p className={styles.verbatim}>{drawing.description}</p>
                  </li>
                ))}
              </ol>
            </section>
          ) : null}
          <section className={styles.documentSection} aria-labelledby="verbatim-claims">
            <h4 id="verbatim-claims">Verbatim claims</h4>
            {report.claims.map((item) => (
              <section className={styles.documentParagraph} key={item.id} aria-labelledby={`claim-${item.id}`}>
                <h5 id={`claim-${item.id}`} tabIndex={-1}>Claim {item.number} · <code>{item.id}</code></h5>
                <p className={styles.verbatim}>{item.text}</p>
              </section>
            ))}
          </section>
          <section className={styles.documentSection} aria-labelledby="approved-excerpts">
            <h4 id="approved-excerpts">Approved excerpts</h4>
            {report.sources.map((source) => (
              <section className={styles.documentParagraph} key={source.id} aria-labelledby={`source-${source.id}`}>
                <h5 id={`source-${source.id}`} tabIndex={-1}><code>{source.id}</code> · {source.locator}</h5>
                <p className={styles.verbatim}>{source.text}</p>
                {source.answerTo && (
                  <p className={styles.recordMeta}>
                    Approved for <code>{source.answerTo.elementId}</code> in <code>{source.answerTo.slotId}</code>.{" "}
                    <a href={`?job=${encodeURIComponent(source.answerTo.jobId)}#evidence-question-${encodeURIComponent(source.answerTo.questionId)}`}>
                      See original inventor question
                    </a>
                  </p>
                )}
                {source.claimTextOnly && <p className={styles.helper}>This excerpt reproduces claim text and does not qualify as separate evidence.</p>}
              </section>
            ))}
          </section>
        </article>
      </div>
    </section>
  );
}
