"use client";

import { useState } from "react";
import { Badge, Callout, Card, PageHeader } from "../components/ui";

type ScrubbedQuery = {
  queryId: string;
  payload: { keywords: string[]; cpc: string[]; ipc: string[]; publicTerms: string[] };
  payloadSha256: string;
  scrubberVersion: string;
  status: string;
};

export function SearchSandboxClient() {
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [keywordsText, setKeywordsText] = useState("optical sorting, pneumatic diverter, vibrating feeder");
  const [cpcText, setCpcText] = useState("B07C5/342");
  const [ipcText, setIpcText] = useState("B07C5/34");
  const [queries, setQueries] = useState<ScrubbedQuery[]>([]);
  const [inpassInfo, setInpassInfo] = useState<{ url?: string; notice?: string; instructions?: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "warn" | "info"; text: string } | null>(null);

  async function mintSearchSession() {
    setBusy(true);
    setNotice(null);
    const res = await fetch("/api/search/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || "Could not issue isolated search sandbox session." });
      return;
    }
    setSessionToken(data.token ?? data.searchSessionToken ?? null);
    setNotice({
      tone: "ok",
      text: "Issued isolated air-gapped search session token (strictly separated from drafting plane credentials).",
    });
  }

  async function submitScrubbedQuery() {
    if (!sessionToken) {
      setNotice({ tone: "error", text: "Start an isolated search session first." });
      return;
    }
    setBusy(true);
    setNotice(null);
    const split = (s: string) =>
      s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
    const res = await fetch("/api/search/queries", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-search-session": sessionToken,
      },
      body: JSON.stringify({
        keywords: split(keywordsText),
        cpc: split(cpcText),
        ipc: split(ipcText),
        publicTerms: [],
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({
        tone: "error",
        text: `Scrubber Rejected (${data.code ?? res.status}): ${data.reason ?? data.error ?? "Disallowed confidential content detected."}`,
      });
      return;
    }
    setQueries((prev) => [data as ScrubbedQuery, ...prev]);
    setNotice({
      tone: "ok",
      text: `Scrubber PASSED (${data.scrubberVersion}). Query ${String(data.queryId).slice(0, 8)} is staged pending explicit human dispatch approval.`,
    });
  }

  async function approveDispatch(queryId: string) {
    if (!sessionToken) return;
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/search/queries/${queryId}/approval`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-search-session": sessionToken,
      },
      body: JSON.stringify({
        provider: "epo_ops",
        endpoint: "https://ops.epo.org/3.2/rest-services/published-data/search",
        residency: "EU",
        approvePayload: true,
        approveEndpoint: true,
        approveResidency: true,
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || "Dispatch approval rejected." });
      return;
    }
    setQueries((prev) => prev.map((q) => (q.queryId === queryId ? { ...q, status: "approved" } : q)));
    setNotice({ tone: "ok", text: `Explicit payload/endpoint/residency approval recorded for query ${queryId.slice(0, 8)}.` });
  }

  async function loadInpassLink() {
    if (!sessionToken) return;
    setBusy(true);
    setNotice(null);
    const res = await fetch("/api/search/inpass", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-search-session": sessionToken,
      },
      body: JSON.stringify({ query: keywordsText.slice(0, 120) }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || "Could not fetch manual INPASS handoff link." });
      return;
    }
    setInpassInfo(data);
    setNotice({ tone: "ok", text: "Official manual IP India INPASS portal link ready." });
  }

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Air-Gapped Prior-Art Search Plane"
        title={
          <>
            Search sandbox <em>& deterministic scrubber.</em>
          </>
        }
        lead="Search sessions run in an isolated database schema with separate tokens. A deterministic scrubber hard-blocks claim wording, inventor names, PII, codenames, and exact parameters before any external search payload can be approved."
        actions={
          <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={mintSearchSession}>
            {sessionToken ? "Rotate Search Session" : "Start Isolated Search Session"}
          </button>
        }
      />

      <Callout tone="warn" title="Air-Gap Rules — Never Paste Claims or Unpublished Disclosures">
        Only generic public technical keywords and IPC/CPC classifications are allowed. Raw search hits auto-purge after
        90 days (paused automatically if a matter Litigation Hold is active). <code>api.parallel.ai</code> PAYG endpoints
        are hard-blocked.
      </Callout>

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      <div className="ps-grid-2">
        <Card
          title="1. Scrubbed Query Composer"
          subtitle="Test safe generic terms, or try pasting claim wording ('comprising wherein') or an email to see instant scrubber blocking."
          action={
            <Badge tone={sessionToken ? "ok" : "warn"}>
              {sessionToken ? "Search Session Active ✓" : "Session Not Started"}
            </Badge>
          }
        >
          <label className="ps-field">
            <span className="ps-label">Generic Public Keywords (comma-separated, max 12)</span>
            <input className="ps-input" value={keywordsText} onChange={(e) => setKeywordsText(e.target.value)} />
          </label>
          <div className="ps-grid-2">
            <label className="ps-field">
              <span className="ps-label">CPC Classifications</span>
              <input className="ps-input" value={cpcText} onChange={(e) => setCpcText(e.target.value)} />
            </label>
            <label className="ps-field">
              <span className="ps-label">IPC Classifications</span>
              <input className="ps-input" value={ipcText} onChange={(e) => setIpcText(e.target.value)} />
            </label>
          </div>
          <div className="ps-row">
            <button
              type="button"
              className="ps-btn ps-btn-primary"
              disabled={busy || !sessionToken}
              onClick={submitScrubbedQuery}
            >
              Scrub & Stage Query
            </button>
            <button
              type="button"
              className="ps-btn"
              onClick={() => setKeywordsText("A method comprising wherein inventor@corp.com")}
            >
              Test Scrubber Rejection
            </button>
            <button
              type="button"
              className="ps-btn"
              onClick={() => setKeywordsText("optical sorting, pneumatic diverter, vibrating feeder")}
            >
              Reset Safe Terms
            </button>
          </div>
        </Card>

        <Card
          title="2. Manual IP India INPASS Portal"
          subtitle="IP India INPASS requires manual practitioner search; Patent Studio never scrapes or automates CAPTCHA portals."
        >
          <p className="ps-small ps-muted">
            Retrieve the official manual INPASS handoff link and paste bibliographic hits into your matter’s IDS & Form 3 ledger.
          </p>
          <div>
            <button type="button" className="ps-btn" disabled={!sessionToken} onClick={loadInpassLink}>
              Get Official INPASS Portal Link
            </button>
          </div>
          {inpassInfo && (
            <Callout tone="info" title="Official Manual INPASS Handoff">
              <p className="ps-small">
                {inpassInfo.notice ?? inpassInfo.instructions?.[0] ?? "Open INPASS manually in your browser:"}
              </p>
              {inpassInfo.url && (
                <a href={inpassInfo.url} target="_blank" rel="noreferrer" className="ps-mono ps-small">
                  {inpassInfo.url} ↗
                </a>
              )}
              {Array.isArray(inpassInfo.instructions) && inpassInfo.instructions.length > 1 && (
                <ul className="ps-small" style={{ margin: "0.4rem 0 0", paddingLeft: "1.1rem" }}>
                  {inpassInfo.instructions.slice(1).map((step, i) => (
                    <li key={i}>{step}</li>
                  ))}
                </ul>
              )}
            </Callout>
          )}
        </Card>
      </div>

      {queries.length > 0 && (
        <Card title={`Scrubbed Queries (${queries.length})`} subtitle="Each scrubbed payload requires explicit human approval of target endpoint & residency before dispatch.">
          <div className="ps-stack-sm">
            {queries.map((q) => (
              <div key={q.queryId} className="ps-card ps-card-tint" style={{ padding: "0.95rem" }}>
                <div className="ps-row-between">
                  <div className="ps-row">
                    <span className="ps-chip">{q.queryId.slice(0, 8)}</span>
                    <Badge tone={q.status === "approved" ? "ok" : "warn"}>{q.status}</Badge>
                    <span className="ps-mono ps-small ps-muted">SHA-256: {q.payloadSha256.slice(0, 12)}</span>
                  </div>
                  {q.status === "pending_approval" && (
                    <button
                      type="button"
                      className="ps-btn ps-btn-sm ps-btn-primary"
                      disabled={busy}
                      onClick={() => approveDispatch(q.queryId)}
                    >
                      Approve EPO OPS Dispatch
                    </button>
                  )}
                </div>
                <div className="ps-row" style={{ marginTop: "0.45rem" }}>
                  {q.payload.keywords.map((k) => (
                    <span key={k} className="ps-chip">{k}</span>
                  ))}
                  {q.payload.cpc.map((c) => (
                    <Badge key={c} tone="info">CPC {c}</Badge>
                  ))}
                  {q.payload.ipc.map((c) => (
                    <Badge key={c} tone="zdr">IPC {c}</Badge>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
