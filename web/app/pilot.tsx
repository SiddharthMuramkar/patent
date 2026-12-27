"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import example from "../fixtures/synthetic-intake.json";
import { DrawingIntake, drawingPayload, type DrawingEntry } from "./drawing-intake";
import { RevisionReview } from "./revision-review";
import { RevisionExports } from "./revision-exports";
import styles from "./pilot.module.css";
import type { DraftReview } from "../src/draft-review";
import type { Job } from "../src/database";
import type { Intake, IntakeIssue } from "../src/intake";

type Element = Intake["claims"][number]["elements"][number] & { key: number };
type Claim = Omit<Intake["claims"][number], "number" | "parentIds" | "elements"> & {
  key: number;
  number: string;
  parentIds: string;
  elements: Element[];
};
type Excerpt = Intake["excerpts"][number] & { key: number };
type GlossaryEntry = NonNullable<Intake["glossary"]>[number] & { key: number };
type Problem = { error: string; issues?: IntakeIssue[] };

const statusText = {
  queued: "Queued — waiting for the background worker.",
  running: "Drafting — the background worker is assembling this revision.",
  succeeded: "Complete — the draft is ready for review.",
  blocked: "Blocked — see the revision findings.",
  failed: "Failed — the worker did not finish this revision.",
  paused: "Paused — resume on the same revision when ready.",
} satisfies Record<Job["status"], string>;

const statusTitle = {
  queued: "Queued",
  running: "Drafting",
  succeeded: "Ready for review",
  blocked: "Blocked",
  failed: "Failed",
  paused: "Paused",
} satisfies Record<Job["status"], string>;

function stageTitle(stage: string) {
  if (stage.startsWith("details-")) return "Detailed description";
  return ({
    queued: "Waiting to start", outline: "Planning an outline", background: "Drafting background",
    drawings: "Describing drawings", summary: "Drafting summary", abstract: "Drafting abstract",
    review: "Checking the draft", export: "Preparing the DOCX",
  } as Record<string, string>)[stage] ?? stage;
}

function isPending(job: Job) {
  return job.status === "queued" || job.status === "running";
}

function problemPath(path: string) {
  return path
    .replace(/^(claims|excerpts|glossary|drawings)\.(\d+)/, (_, list, i) =>
      `${({ claims: "Claim", excerpts: "Excerpt", glossary: "Glossary entry", drawings: "Drawing" } as Record<string, string>)[list]} ${Number(i) + 1}`)
    .replace(/\.elements\.(\d+)/, (_, i) => ` / element ${Number(i) + 1}`)
    .replaceAll(".", " / ");
}

function ClaimEditor({ claim, index, nextKey, onEdit, onConfirm, onRemove }: {
  claim: Claim;
  index: number;
  nextKey: () => number;
  onEdit: (claim: Claim) => void;
  onConfirm: (claim: Claim) => void;
  onRemove: () => void;
}) {
  const textArea = useRef<HTMLTextAreaElement>(null);
  const [selectionError, setSelectionError] = useState("");
  const prefix = `claim-${claim.key}`;

  function updateClaim(change: Partial<Claim>) {
    onEdit({ ...claim, ...change, elements: claim.elements.map((element) => ({ ...element, confirmed: false })) });
  }

  function capture(existing?: Element) {
    const area = textArea.current;
    if (!area) return;
    const { selectionStart: start, selectionEnd: end, value } = area;
    const text = value.slice(start, end);
    if (!text.trim()) {
      setSelectionError("Highlight the exact words in the claim text first.");
      area.focus();
      return;
    }
    setSelectionError("");
    const key = existing?.key ?? nextKey();
    const element = { key, id: existing?.id ?? `E${key}`, start, end, text, confirmed: false };
    onEdit({
      ...claim,
      elements: existing
        ? claim.elements.map((item) => item.key === existing.key ? element : item)
        : [...claim.elements, element],
    });
  }

  return (
    <fieldset className="pilot-record">
      <legend>Claim {index + 1}</legend>
      <div className="pilot-grid">
        <label htmlFor={`${prefix}-number`}>Claim number
          <input id={`${prefix}-number`} name={`${prefix}-number`} inputMode="numeric" pattern="[1-9][0-9]*" required
            value={claim.number} onChange={(event) => updateClaim({ number: event.target.value })} />
        </label>
        <label htmlFor={`${prefix}-id`}>Claim ID
          <input id={`${prefix}-id`} name={`${prefix}-id`} spellCheck={false} required value={claim.id}
            onChange={(event) => updateClaim({ id: event.target.value })} />
        </label>
        <label htmlFor={`${prefix}-parents`}>Earlier parent IDs (optional)
          <input id={`${prefix}-parents`} name={`${prefix}-parents`} spellCheck={false} value={claim.parentIds}
            aria-describedby={`${prefix}-parents-help`} onChange={(event) => updateClaim({ parentIds: event.target.value })} />
          <span id={`${prefix}-parents-help`} className="pilot-hint">Comma-separated. Leave blank for an independent claim.</span>
        </label>
      </div>
      <label htmlFor={`${prefix}-text`}>Verbatim claim text
        <textarea id={`${prefix}-text`} name={`${prefix}-text`} ref={textArea} required rows={3} value={claim.text}
          aria-describedby={`${prefix}-span-help`} onChange={(event) => {
            setSelectionError("");
            updateClaim({ text: event.target.value });
          }} />
      </label>
      <p id={`${prefix}-span-help`} className="pilot-hint">Select exact words in the claim above, then add or update an element.</p>
      <p role="status" className="pilot-error">{selectionError}</p>
      {claim.elements.map((element, elementIndex) => (
        <fieldset key={element.key} className="pilot-element">
          <legend>Element {elementIndex + 1}</legend>
          <label htmlFor={`element-${element.key}-id`}>Element ID
            <input id={`element-${element.key}-id`} name={`element-${element.key}-id`} required spellCheck={false}
              value={element.id} onChange={(event) => onEdit({
                ...claim,
                elements: claim.elements.map((item) => item.key !== element.key ? item : {
                  ...item, id: event.target.value, confirmed: false,
                }),
              })} />
          </label>
          <p className="pilot-span"><strong>{element.text}</strong><small>Offsets {element.start}–{element.end} (end excluded)</small></p>
          <label className="pilot-check">
            <input type="checkbox" name={`element-${element.key}-confirmed`} checked={element.confirmed} required
              onChange={(event) => onConfirm({
                ...claim,
                elements: claim.elements.map((item) => item.key === element.key ? { ...item, confirmed: event.target.checked } : item),
              })} />
            Confirm this exact claim span
          </label>
          <div className="pilot-actions">
            <button type="button" onClick={() => capture(element)}>Update from selection</button>
            <button type="button" aria-label={`Remove element ${elementIndex + 1} from claim ${index + 1}`}
              onClick={() => onEdit({ ...claim, elements: claim.elements.filter((item) => item.key !== element.key) })}>Remove element</button>
          </div>
        </fieldset>
      ))}
      <div className="pilot-actions">
        <button type="button" onClick={() => capture()}>Add element from selection</button>
        <button type="button" aria-label={`Remove claim ${index + 1}`} onClick={onRemove}>Remove claim</button>
      </div>
    </fieldset>
  );
}

export function Pilot({ projectId, initialJobId, liveRequestKiB }: {
  projectId: string; initialJobId?: string; liveRequestKiB?: number;
}) {
  const sequence = useRef(0);
  const nextKey = () => ++sequence.current;
  const [title, setTitle] = useState("");
  const [claims, setClaims] = useState<Claim[]>([]);
  const [excerpts, setExcerpts] = useState<Excerpt[]>([]);
  const [glossary, setGlossary] = useState<GlossaryEntry[]>([]);
  const [drawings, setDrawings] = useState<DrawingEntry[]>([]);
  const [attested, setAttested] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [jobId, setJobId] = useState(initialJobId);
  const [job, setJob] = useState<Job | null>(null);
  const [statusError, setStatusError] = useState("");
  const [resumePending, setResumePending] = useState(false);
  const [resumeError, setResumeError] = useState<{ jobId: string; message: string } | null>(null);
  const [review, setReview] = useState<DraftReview | null>(null);
  const [reviewError, setReviewError] = useState<string>();
  const issueBox = useRef<HTMLDivElement>(null);
  const revisionHeading = useRef<HTMLHeadingElement>(null);
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/jobs`;
  const trackedJob = job?.jobId === jobId ? job : null;
  const terminal = Boolean(trackedJob && !isPending(trackedJob));
  const trackedReview = review && review.jobId === jobId ? review : null;

  useEffect(() => {
    if (problem) issueBox.current?.focus();
  }, [problem]);

  useEffect(() => {
    if (!jobId || terminal) return;
    const controller = new AbortController();
    const statusUrl = `${endpoint}/${encodeURIComponent(jobId)}`;
    let timeout: ReturnType<typeof setTimeout>;

    async function readStatus() {
      try {
        const response = await fetch(statusUrl, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if ([401, 403, 404].includes(response.status)) {
          setJob(null);
          setStatusError(response.status === 401 ? "Sign in again to track this revision." : "This revision is not available.");
          return;
        }
        if (!response.ok) throw new Error("status_unavailable");
        const current: Job = await response.json();
        if (controller.signal.aborted) return;
        setStatusError("");
        setJob(current);
        if (isPending(current)) timeout = setTimeout(readStatus, 2000);
      } catch {
        if (controller.signal.aborted) return;
        setStatusError("Could not reach the pilot. Checking again shortly.");
        timeout = setTimeout(readStatus, 5000);
      }
    }

    void readStatus();
    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  }, [endpoint, jobId, terminal]);

  useEffect(() => {
    if (!jobId || !terminal) return;
    const controller = new AbortController();
    const reviewUrl = `${endpoint}/${encodeURIComponent(jobId)}/review`;
    async function readReview() {
      try {
        const response = await fetch(reviewUrl, {
          cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error("review_unavailable");
        const result: DraftReview = await response.json();
        if (!controller.signal.aborted) setReview(result);
      } catch {
        if (!controller.signal.aborted) setReviewError(jobId);
      }
    }
    void readReview();
    return () => controller.abort();
  }, [endpoint, jobId, terminal]);

  async function resume(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (resumePending || trackedJob?.status !== "paused") return;
    const { jobId } = trackedJob;
    const action = event.currentTarget.action;
    setResumePending(true);
    setResumeError(null);
    try {
      const response = await fetch(action, {
        method: "POST",
        headers: { accept: "application/json" },
        cache: "no-store",
      });
      if (!response.ok) {
        const message = response.status === 409
          ? "This revision is no longer paused. Reload the tracking link to check."
          : "Could not resume this revision. Try again.";
        setResumeError({ jobId, message });
        return;
      }
      const resumed: Job = await response.json();
      setJob((current) => current?.jobId === resumed.jobId ? resumed : current);
      setReview((current) => current?.jobId === resumed.jobId ? null : current);
      setReviewError((current) => current === resumed.jobId ? undefined : current);
    } catch {
      setResumeError({ jobId, message: "Could not resume this revision. Try again." });
    } finally {
      setResumePending(false);
    }
  }

  function changed() {
    setAttested(false);
    setProblem(null);
  }

  function loadExample() {
    setTitle(example.title);
    setClaims(example.claims.map((claim) => ({
      ...claim,
      key: nextKey(),
      number: String(claim.number),
      parentIds: claim.parentIds.join(", "),
      elements: claim.elements.map((element) => ({ ...element, key: nextKey(), confirmed: false })),
    })));
    setExcerpts(example.excerpts.map((excerpt) => ({ ...excerpt, key: nextKey(), approved: false })));
    setGlossary(example.glossary.map((entry) => ({ ...entry, key: nextKey() })));
    setDrawings([]);
    changed();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (!claims.length || claims.some((claim) => !claim.elements.length) || !excerpts.length) {
      setProblem({ error: "Supply a claim with at least one element per claim, and at least one approved excerpt." });
      return;
    }
    const intake = {
      dataClass: "synthetic",
      syntheticAttestation: attested,
      title,
      claims: claims.map(({ key: _key, number, parentIds, elements, ...claim }) => ({
        ...claim,
        number: Number(number),
        parentIds: parentIds.split(",").map((id) => id.trim()).filter(Boolean),
        elements: elements.map(({ key: _elementKey, ...element }) => element),
      })),
      excerpts: excerpts.map(({ key: _key, ...excerpt }) => excerpt),
      ...(glossary.length ? { glossary: glossary.map(({ key: _key, ...entry }) => entry) } : {}),
    };
    setProblem(null);
    setPending(true);
    try {
      let serialized: string;
      try {
        serialized = JSON.stringify(drawings.length ? { ...intake, drawings: await drawingPayload(drawings, intake) } : intake);
      } catch (error) {
        setProblem({ error: error instanceof Error ? error.message : "Could not prepare the drawing files." });
        return;
      }
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: serialized,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        setProblem(body && typeof body.error === "string" ? body : {
          error: response.status === 413 ? "Intake exceeds the request size limit." : "Could not queue this revision. Try again.",
        });
        return;
      }
      const current = await response.json() as Job;
      const url = new URL(window.location.href);
      url.search = "";
      url.hash = "";
      url.searchParams.set("job", current.jobId);
      window.history.replaceState(null, "", url);
      setStatusError("");
      setReviewError(undefined);
      setJob(current);
      setJobId(current.jobId);
      revisionHeading.current?.focus();
    } catch {
      setProblem({ error: "Could not queue this revision. Try again." });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className={`pilot-workspace ${styles.workspace}`}>
      <header className={styles.workspaceTitle}>
        <div>
          <p className={styles.eyebrow}>Patent Studio / Private workspace</p>
          <h1>Drafting workspace</h1>
          <p className={styles.helper}>Prepare the record, check the evidence, and export the reviewed revision.</p>
        </div>
        <a href="#pilot-intake-title" className={styles.strongAction}>
          New intake <span aria-hidden="true">↘</span>
        </a>
      </header>
      <aside className={styles.restriction} aria-label="Workspace restriction">
        <span aria-hidden="true" className={styles.seal}>✦</span>
        <div>
          <p className={styles.eyebrow}>Synthetic data only</p>
          <p>Use fictional examples. Never enter real claims, inventor notes, drawings, or confidential material.</p>
        </div>
      </aside>

      <section className={styles.statusSheet} data-idle={!jobId} id="revision-status" aria-labelledby="pilot-progress-title">
        <header className={styles.sheetHeading}>
          <div>
            <p className={styles.eyebrow}>01 / Revision register</p>
            <h2 id="pilot-progress-title" ref={revisionHeading} tabIndex={-1}>Revision status</h2>
          </div>
          <span className={styles.statusStamp} data-tone={trackedJob?.status ?? (statusError ? "failed" : undefined)}>
            {trackedJob ? statusTitle[trackedJob.status] : statusError ? "Status unavailable" : jobId ? "Tracking" : "Ready for intake"}
          </span>
        </header>
        <p role="status" className={styles.helper}>
          {statusError || (trackedJob?.errorCode === "inference_context_limit"
            ? "Blocked — live drafting input is too large. Shorten the relevant excerpts and submit a new revision."
            : trackedJob ? statusText[trackedJob.status] : jobId
            ? "Checking this revision…" : "Create an intake below to start a revision.")}
        </p>
        {trackedJob && (
          <dl className={styles.statusMeta}>
            <div><dt>Revision</dt><dd><code>{trackedJob.revisionId}</code></dd></div>
            <div><dt>Worker stage</dt><dd>{stageTitle(trackedJob.stage)}</dd></div>
            {trackedJob.errorCode && <div><dt>Failure code</dt><dd><code>{trackedJob.errorCode}</code></dd></div>}
          </dl>
        )}
        {trackedJob && (
          <div className={styles.statusActions}>
            <a href={`?job=${encodeURIComponent(trackedJob.jobId)}`}>Open tracking link <span aria-hidden="true">↗</span></a>
            {trackedReview?.report && <a href="#pilot-review-title">Go to draft review <span aria-hidden="true">↓</span></a>}
          </div>
        )}
        {trackedJob?.status === "paused" && (
          <form className={styles.resume} action={`${endpoint}/${encodeURIComponent(trackedJob.jobId)}/resume`} method="post"
            aria-label="Resume paused revision" onSubmit={resume}>
            <p>Accepted sections carry over. To change the intake, submit a new revision below.</p>
            <button className={styles.strongAction} type="submit" disabled={resumePending}>{resumePending ? "Resuming…" : "Resume revision"}</button>
            <p className="pilot-error" role="status">{resumeError?.jobId === trackedJob.jobId ? resumeError.message : null}</p>
          </form>
        )}
      </section>
      {terminal && trackedReview?.report && (
        <RevisionReview key={trackedReview.jobId} report={trackedReview.report}
          evidenceUrl={trackedReview.status === "paused" ? undefined : `${endpoint}/${encodeURIComponent(trackedReview.jobId)}/evidence`} />
      )}
      {terminal && trackedReview && <RevisionExports projectId={projectId} review={trackedReview} />}
      {terminal && !trackedReview && (
        <p role="status" className={styles.helper}>
          {reviewError === jobId ? "Could not load the review. Reload the tracking link to try again." : "Loading draft review…"}
        </p>
      )}
      {terminal && trackedReview && !trackedReview.report && <p className={styles.helper}>No draft review is available for this revision.</p>}

      <div className={styles.intakeLayout}>
        <nav className={styles.stepNav} aria-label="Intake sections">
          <p className={styles.eyebrow}>Intake index</p>
          <ol>
            <li><a href="#pilot-claims-title"><span>01</span> Claims</a></li>
            <li><a href="#pilot-excerpts-title"><span>02</span> Evidence &amp; drawings</a></li>
            <li><a href="#pilot-confirm-title"><span>03</span> Confirm &amp; queue</a></li>
          </ol>
        </nav>

        <form action={endpoint} method="post" aria-labelledby="pilot-intake-title" onSubmit={submit}>
          <fieldset className={`pilot-intake ${styles.intake}`} disabled={pending}>
            <legend className={styles.srOnly}>New intake</legend>
            <header className={styles.intakeHeading}>
              <div>
                <p className={styles.eyebrow}>Drafting workspace</p>
                <h2 id="pilot-intake-title" tabIndex={-1}>New intake</h2>
                <p className={styles.helper}>Capture the source text, drawings, and approvals. Submission freezes the intake for drafting. Max 2 MiB total.</p>
                {liveRequestKiB && <p className={styles.helper}>Live drafting allows {liveRequestKiB} KiB per model request, including the prompt and schema. Keep approved excerpts focused. Drawing files are not sent.</p>}
              </div>
              <button type="button" onClick={loadExample}>Load fictional example <span aria-hidden="true">↗</span></button>
            </header>

            <section className="pilot-section" aria-labelledby="pilot-claims-title">
              <div className={styles.stepHeading}>
                <span aria-hidden="true">01</span>
                <div>
                  <h3 id="pilot-claims-title" tabIndex={-1}>Claims</h3>
                  <p className="pilot-hint">Enter claims in order and confirm each exact text span separately.</p>
                </div>
              </div>
              <label className="pilot-title" htmlFor="pilot-title">Working title
                <input id="pilot-title" name="title" placeholder="e.g. Imaginary tabletop moon sorter" value={title}
                  required onChange={(event) => { changed(); setTitle(event.target.value); }} />
              </label>
              {claims.length === 0 && <p className={styles.emptyField}>No claims yet. Add a claim or load the fictional example to begin.</p>}
              {claims.map((claim, index) => (
                <ClaimEditor key={claim.key} claim={claim} index={index} nextKey={nextKey}
                  onEdit={(updated) => { changed(); setClaims(claims.map((item) => item.key === claim.key ? updated : item)); }}
                  onConfirm={(updated) => { setProblem(null); setClaims(claims.map((item) => item.key === claim.key ? updated : item)); }}
                  onRemove={() => { changed(); setClaims(claims.filter((item) => item.key !== claim.key)); }} />
              ))}
              <button type="button" onClick={() => {
                changed();
                const key = nextKey();
                setClaims([...claims, { key, id: `C${key}`, number: String(claims.length + 1), text: "", parentIds: "", elements: [] }]);
              }}>Add claim</button>
            </section>

            <section className="pilot-section" aria-labelledby="pilot-excerpts-title">
              <div className={styles.stepHeading}>
                <span aria-hidden="true">02</span>
                <div>
                  <h3 id="pilot-excerpts-title" tabIndex={-1}>Evidence &amp; drawings</h3>
                  <p className="pilot-hint">Give each fictional excerpt a stable ID and locator, then approve it for this revision.</p>
                </div>
              </div>
              <h4>Source excerpts</h4>
              {excerpts.length === 0 && <p className={styles.emptyField}>No excerpts yet. Add a source you can find and verify.</p>}
              {excerpts.map((excerpt, index) => {
                const prefix = `excerpt-${excerpt.key}`;
                function update(patch: Partial<Excerpt>) {
                  changed();
                  setExcerpts(excerpts.map((item) => item.key === excerpt.key ? { ...item, approved: false, ...patch } : item));
                }
                return (
                  <fieldset className="pilot-record" key={excerpt.key}>
                    <legend>Excerpt {index + 1}</legend>
                    <div className="pilot-grid">
                      <label htmlFor={`${prefix}-id`}>Source ID
                        <input id={`${prefix}-id`} name={`${prefix}-id`} spellCheck={false} value={excerpt.id} required
                          onChange={(event) => update({ id: event.target.value })} />
                      </label>
                      <label htmlFor={`${prefix}-locator`}>Source locator
                        <input id={`${prefix}-locator`} name={`${prefix}-locator`} value={excerpt.locator} required
                          onChange={(event) => update({ locator: event.target.value })} />
                      </label>
                    </div>
                    <label htmlFor={`${prefix}-text`}>Verbatim excerpt
                      <textarea id={`${prefix}-text`} name={`${prefix}-text`} rows={3} value={excerpt.text} required
                        onChange={(event) => update({ text: event.target.value })} />
                    </label>
                    <label className="pilot-check">
                      <input type="checkbox" name={`${prefix}-approved`} checked={excerpt.approved} required
                        onChange={(event) => {
                          setProblem(null);
                          const approved = event.target.checked;
                          setExcerpts(excerpts.map((item) => item.key === excerpt.key ? { ...item, approved } : item));
                        }} />
                      Approve this fictional excerpt
                    </label>
                    <button type="button" aria-label={`Remove excerpt ${index + 1}`}
                      onClick={() => { changed(); setExcerpts(excerpts.filter((item) => item.key !== excerpt.key)); }}>Remove excerpt</button>
                  </fieldset>
                );
              })}
              <button type="button" onClick={() => {
                changed();
                const key = nextKey();
                setExcerpts([...excerpts, { key, id: `S${key}`, locator: "", text: "", approved: false }]);
              }}>Add excerpt</button>

              <DrawingIntake drawings={drawings} nextKey={nextKey} onChange={(entries) => {
                changed();
                setDrawings(entries);
              }} />
              <section className="pilot-section" aria-labelledby="pilot-glossary-title">
                <h4 id="pilot-glossary-title">Glossary <span className="pilot-hint">(optional)</span></h4>
                {glossary.map((entry, index) => {
                  const prefix = `glossary-${entry.key}`;
                  function update(patch: Partial<GlossaryEntry>) {
                    changed();
                    setGlossary(glossary.map((item) => item.key === entry.key ? { ...item, ...patch } : item));
                  }
                  return (
                    <fieldset className="pilot-record" key={entry.key}>
                      <legend>Glossary entry {index + 1}</legend>
                      <div className="pilot-grid">
                        <label htmlFor={`${prefix}-term`}>Term
                          <input id={`${prefix}-term`} name={`${prefix}-term`} value={entry.term} required onChange={(event) => update({ term: event.target.value })} />
                        </label>
                        <label htmlFor={`${prefix}-definition`}>Definition
                          <input id={`${prefix}-definition`} name={`${prefix}-definition`} value={entry.definition} required
                            onChange={(event) => update({ definition: event.target.value })} />
                        </label>
                      </div>
                      <button type="button" aria-label={`Remove term ${index + 1}`}
                        onClick={() => { changed(); setGlossary(glossary.filter((item) => item.key !== entry.key)); }}>Remove term</button>
                    </fieldset>
                  );
                })}
                <button type="button" onClick={() => {
                  changed();
                  setGlossary([...glossary, { key: nextKey(), term: "", definition: "" }]);
                }}>Add term</button>
              </section>
            </section>
            <section className="pilot-submit" aria-labelledby="pilot-confirm-title">
              <div className={styles.stepHeading}>
                <span aria-hidden="true">03</span>
                <div>
                  <h3 id="pilot-confirm-title" tabIndex={-1}>Confirm &amp; queue</h3>
                  <p className="pilot-hint">
                    {claims.length} {claims.length === 1 ? "claim" : "claims"} · {excerpts.length} {excerpts.length === 1 ? "excerpt" : "excerpts"}
                    {" · "}{drawings.length} {drawings.length === 1 ? "drawing" : "drawings"}
                  </p>
                </div>
              </div>
              <label className="pilot-check">
                <input type="checkbox" name="syntheticAttestation" required checked={attested}
                  onChange={(event) => { setProblem(null); setAttested(event.target.checked); }} />
                I confirm that all of this material is fictional.
              </label>
              {problem && (
                <div className="pilot-problem" ref={issueBox} tabIndex={-1}>
                  <p><strong>{problem.error}</strong></p>
                  {problem.issues?.length ? (
                    <ul>{problem.issues.map(({ path, message }, index) => <li key={index}>{problemPath(path)}: {message}</li>)}</ul>
                  ) : null}
                </div>
              )}
              <button className={styles.strongAction} type="submit">
                {pending ? "Queuing revision…" : "Freeze and queue revision"} <span aria-hidden="true">↗</span>
              </button>
            </section>
          </fieldset>
        </form>
      </div>
    </div>
  );
}
