import type { DraftReview } from "../src/draft-review";

export function RevisionExports({ projectId, review }: { projectId: string; review: DraftReview }) {
  const downloadUrl = (revisionId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/docx`;
  return (
    <section className="pilot-progress">
      <h2>Revision export</h2>
      {review.exports.current ? (
        <>
          <p><a href={downloadUrl(review.revisionId)}>Download this revision (DOCX)</a></p>
          <p>Draft — for review, not for filing. Edits in Word are outside this checked revision.</p>
        </>
      ) : (
        <p>No DOCX for this revision.</p>
      )}
      {review.exports.history.length > 0 && (
        <>
          <h3>Previous revision exports</h3>
          <p>These files are from earlier revisions, not this draft.</p>
          <ol>
            {review.exports.history.map((revisionId) => (
              <li key={revisionId}><a href={downloadUrl(revisionId)}>DOCX for revision {revisionId}</a></li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
