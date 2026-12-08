"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { lookupPath, queryLengthLimit, validPublicQuery, type ReferenceHit } from "../../src/public-reference-contract";
import styles from "./reference-lookup.module.css";

export function ReferenceLookup() {
  const [ready, setReady] = useState(false);
  const [query, setQuery] = useState("");
  const [reviewed, setReviewed] = useState<string | null>(null);
  const [confirmedPublic, setConfirmedPublic] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState("");
  const [results, setResults] = useState<ReferenceHit[] | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const active = useRef<AbortController>(null);

  useEffect(() => {
    setReady(true);
    const hide = () => {
      active.current?.abort();
      // Hide even if the browser freezes the page before React can render again.
      if (container.current) container.current.hidden = true;
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", restore);
    return () => {
      active.current?.abort();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", restore);
    };
  }, []);

  useEffect(() => {
    if (reviewed !== null) reviewHeading.current?.focus();
  }, [reviewed]);

  function clearPreview() {
    setReviewed(null);
    setConfirmedPublic(false);
  }

  function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || active.current) return;
    clearPreview();
    setResults(null);
    if (!validPublicQuery(query)) {
      setProblem("Enter one non-empty query without control characters.");
      field.current?.focus();
      return;
    }
    setProblem("");
    setReviewed(query);
    reviewHeading.current?.focus();
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (reviewed === null || reviewed !== query || !confirmedPublic || !ready || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    clearPreview();
    try {
      const response = await fetch(lookupPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: reviewed, confirmed: true, publicOnly: true }),
        cache: "no-store",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.status === 401) { setProblem("Sign in again before sending a lookup."); return; }
      if (response.status === 429) { setProblem("Daily lookup limit reached. Try after midnight UTC."); return; }
      if (!response.ok) throw new Error("lookup_unavailable");
      const data: { results: ReferenceHit[] } = await response.json();
      if (!controller.signal.aborted) setResults(data.results);
    } catch {
      if (!controller.signal.aborted) setProblem("Public references are unavailable. Drafting is unaffected.");
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <div ref={container}>
      <search className={`pilot-intake ${styles.lookup}`}>
        <form method="post" action={lookupPath} onSubmit={preview} aria-labelledby="lookup-entry">
          <h2 id="lookup-entry">Enter a public query</h2>
          <label htmlFor="public-query">Public query</label>
          <p id="public-query-hint" className="pilot-hint">Example: NIST thermocouple reference tables</p>
          <input ref={field} id="public-query" name="query" type="search" dir="auto" required maxLength={queryLengthLimit}
            autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} aria-describedby="public-query-hint"
            aria-invalid={problem === "Enter one non-empty query without control characters."}
            disabled={!ready || pending} value={query} onChange={(event) => {
              setQuery(event.target.value);
              setProblem("");
              setResults(null);
              clearPreview();
            }} />
          <button className={styles.button} type="submit" disabled={!ready || pending}>Review query</button>
        </form>
        <noscript>JavaScript is required to review and confirm a query before it is sent.</noscript>
        {reviewed !== null && (
          <form method="post" action={lookupPath} onSubmit={confirm} aria-labelledby="lookup-review">
            <h2 ref={reviewHeading} id="lookup-review" tabIndex={-1}>Exact query to send to Parallel</h2>
            <p className={styles.exactQuery} dir="auto">{reviewed}</p>
            <label className="pilot-check" htmlFor="public-only">
              <input id="public-only" name="public-only" type="checkbox" required checked={confirmedPublic}
                onChange={(event) => setConfirmedPublic(event.target.checked)} />
              I confirm this query contains only already-public, non-sensitive information.
            </label>
            <button className={`pilot-primary ${styles.button}`} type="submit">Confirm and send query</button>
          </form>
        )}
        <p role="status" className={problem ? "pilot-error" : undefined}>
          {problem || (pending ? "Searching public references…" : results ? `${results.length} original source links found.` : "")}
        </p>
        {results && (
          <section className="pilot-section">
            <h2>Original sources</h2>
            {results.length ? (
              <>
                <p>Verify each result at its source. Links open in a new tab.</p>
                <ul className={styles.sources}>{results.map(({ url, title }) => (
                  <li key={url}><a href={url} target="_blank" rel="noopener noreferrer">{title}</a><br />
                    <span className="pilot-hint">{url}</span></li>
                ))}</ul>
              </>
            ) : <p>No source links found.</p>}
          </section>
        )}
      </search>
    </div>
  );
}
