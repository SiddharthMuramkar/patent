import type { DraftReview } from "../src/draft-review";
import styles from "./pilot.module.css";

export function RevisionExports({ projectId, review }: { projectId: string; review: DraftReview }) {
  const downloadUrl = (revisionId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/docx`;
  return (
    <section className={styles.exportSheet} aria-labelledby="revision-export-title">
      <div className={styles.exportTop}>
        <div>
          <p className={styles.eyebrow}>03 / File register</p>
          <h2 id="revision-export-title">Revision export</h2>
          <p className={styles.helper}>{review.exports.current
            ? "Draft — for review, not for filing. Edits in Word are outside this checked revision."
            : "No DOCX for this revision."}</p>
        </div>
        {review.exports.current && (
          <a className={styles.strongAction} href={downloadUrl(review.revisionId)}>
            Download this revision (DOCX) <span aria-hidden="true">↓</span>
          </a>
        )}
      </div>
      {review.exports.history.length > 0 && (
        <details className={styles.exportHistory}>
          <summary>Previous revision exports ({review.exports.history.length})</summary>
          <p className={styles.helper}>These files are from earlier revisions, not this draft.</p>
          <ol>
            {review.exports.history.map((revisionId) => (
              <li key={revisionId}><a href={downloadUrl(revisionId)}>DOCX for revision {revisionId}</a></li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
