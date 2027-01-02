"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader, formatShortDateTime } from "../../../components/ui";

type UploadItem = {
  uploadId: string;
  filename: string;
  byteSize: number;
  contentSha256: string;
  extractionStatus: string;
  previewText: string | null;
  createdAt: string;
};

type KgNode = {
  id: string;
  type: string;
  label: string;
  description: string;
  provenance: string;
  anchor?: { sourceId?: string; start?: number; end?: number };
};

type KgHypothesis = {
  id: string;
  type: string;
  label: string;
  description: string;
  status: string;
  rationale?: string;
};

type KgEdge = {
  id?: string;
  from: string;
  to: string;
  relation: string;
};

type DisclosureState = {
  revisionId: string | null;
  revisionHash: string | null;
  exportBlocked: boolean;
  blockReasons: string[];
  eligibleLinkCount: number;
  document: {
    nodes?: KgNode[];
    edges?: KgEdge[];
    hypotheses?: KgHypothesis[];
    sources?: Array<{ sourceId: string; kind?: string; text?: string }>;
  } | null;
  gaps?: Array<{ gapId: string; checklistKey: string; description: string; status: string }>;
};

type WorkflowCmd = {
  commandId: string;
  phase: string;
  status: string;
  lastError: string | null;
  updatedAt: string | null;
};

const SAMPLE_DISCLOSURE = [
  "Invention: Tabletop Lunar Regolith Optical Sorter.",
  "A striped inclined vibrating ramp feeds regolith particles onto a matte sorting tray bounded by a resilient felt stop along the lower edge.",
  "A dual-band optical sensor mounted 40 mm above the tray measures reflectance contrast between ilmenite grains larger than 200 microns and basaltic fines.",
  "When reflectance exceeds the calibrated threshold, a closed-loop microcontroller triggers a pneumatic diverter valve within 12 milliseconds to route ilmenite into a collection chute.",
  "Ramp vibration frequency is regulated between 35 Hz and 55 Hz based on optical density so grains form a single monolayer prior to inspection.",
  "In an alternative embodiment, an electrostatic deflector plate replaces the pneumatic valve for vacuum-chamber operation.",
].join("\n\n");

export function DisclosureStage({ matterId }: { matterId: string }) {
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [kg, setKg] = useState<DisclosureState | null>(null);
  const [workflows, setWorkflows] = useState<WorkflowCmd[]>([]);
  const [needsAccountSetup, setNeedsAccountSetup] = useState(false);
  const [filename, setFilename] = useState("inventor-notes.txt");
  const [contentText, setContentText] = useState("");
  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "warn" | "info"; text: string } | null>(null);

  // Interview state
  const [interviewSessionId, setInterviewSessionId] = useState<string | null>(null);
  const [interviewQuestions, setInterviewQuestions] = useState<Array<{ checklistKey: string; prompt: string }>>([]);
  const [answerKey, setAnswerKey] = useState("parameters_thresholds");
  const [answerText, setAnswerText] = useState("");

  const loadAll = useCallback(async () => {
    const [uRes, dRes, wRes, pRes] = await Promise.all([
      fetch(`/api/tenancy/matters/${matterId}/uploads`),
      fetch(`/api/tenancy/matters/${matterId}/disclosure`),
      fetch(`/api/tenancy/matters/${matterId}/workflows`),
      fetch("/api/tenancy/profile"),
    ]);
    if (uRes.ok) {
      const uData = await uRes.json();
      setUploads(Array.isArray(uData.uploads) ? uData.uploads : []);
    }
    if (dRes.ok) {
      setKg((await dRes.json()) as DisclosureState);
    }
    if (wRes.ok) {
      const wData = await wRes.json();
      setWorkflows(Array.isArray(wData.commands) ? wData.commands : []);
    }
    if (pRes.ok) {
      const pData = await pRes.json();
      const hasJur = Boolean(pData.residenceJurisdiction);
      const hasUpl = Array.isArray(pData.policyAcceptances) && pData.policyAcceptances.some((a: { policy_key?: string }) => a.policy_key === "upl_clickthrough");
      setNeedsAccountSetup(!hasJur || !hasUpl);
    }
  }, [matterId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setFilename(file.name);
    const text = await file.text();
    setContentText(text);
  }

  async function uploadNotes() {
    if (!contentText.trim()) {
      setNotice({ tone: "error", text: "Paste inventor notes or insert the sample disclosure first." });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/uploads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          filename: filename.trim() || "inventor-notes.txt",
          contentType: "text/plain",
          contentText: contentText.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not upload disclosure notes.");
      setContentText("");
      await loadAll();
      setNotice({ tone: "ok", text: "Disclosure saved and indexed. Click 'Extract Knowledge Graph' to build your span-anchored KG." });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Upload failed." });
    } finally {
      setBusy(false);
    }
  }

  async function runExtraction() {
    setBusy(true);
    setNotice({ tone: "info", text: "Dispatching disclosure extraction workflow to the Python worker…" });
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/workflows`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phase: "disclosure_extract" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not enqueue extraction workflow.");
      const commandId = data.commandId as string;
      setPolling(true);

      let completed = false;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const wRes = await fetch(`/api/tenancy/matters/${matterId}/workflows`);
        if (!wRes.ok) continue;
        const wJson = await wRes.json();
        const list = (wJson.commands ?? []) as WorkflowCmd[];
        setWorkflows(list);
        const target = list.find((c) => c.commandId === commandId);
        if (target?.status === "completed") {
          completed = true;
          break;
        }
        if (target?.status === "failed") {
          throw new Error(target.lastError || "Disclosure extraction workflow failed.");
        }
      }
      await loadAll();
      setNotice(
        completed
          ? { tone: "ok", text: "Knowledge Graph extracted with span anchors! Review nodes and any quarantined hypotheses below." }
          : { tone: "warn", text: "Extraction is still queued — ensure the Python worker (`python -m patent_worker --mode all`) is running." },
      );
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Extraction failed." });
    } finally {
      setPolling(false);
      setBusy(false);
    }
  }

  async function decideHypothesis(hypothesisId: string, decision: "accept" | "reject") {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/disclosure`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "decide_hypothesis",
          hypothesisId,
          decision,
          reason: decision === "accept" ? "Inventor verified in Stage 2 review" : "Rejected during Stage 2 review",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not record hypothesis decision.");
      await loadAll();
      setNotice({ tone: "ok", text: `Hypothesis ${hypothesisId} ${decision === "accept" ? "accepted into eligible KG" : "rejected"}.` });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Decision failed." });
    } finally {
      setBusy(false);
    }
  }

  async function startInterview() {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/disclosure`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "start_interview" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not start gap interview (extract KG first).");
      setInterviewSessionId(data.sessionId);
      const qs = Array.isArray(data.questions) ? data.questions : [];
      setInterviewQuestions(qs);
      if (qs[0]?.checklistKey) setAnswerKey(qs[0].checklistKey);
      setNotice({ tone: "ok", text: `Interview started (${qs.length} targeted gap question(s) generated).` });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Interview failed." });
    } finally {
      setBusy(false);
    }
  }

  async function submitInterviewAnswer(unknown = false) {
    if (!interviewSessionId) return;
    if (!unknown && !answerText.trim()) {
      setNotice({ tone: "error", text: "Enter a grounded technical answer, or click 'I don't know' to log a coverage gap." });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/disclosure`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "answer_interview",
          sessionId: interviewSessionId,
          answers: unknown
            ? [{ checklistKey: answerKey, decision: "I_DONT_KNOW", text: "Inventor does not currently know this parameter." }]
            : [{ checklistKey: answerKey, text: answerText.trim() }],
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not record interview answer.");
      setAnswerText("");
      await loadAll();
      setNotice({
        tone: "ok",
        text: unknown
          ? `Logged explicit coverage gap for ${answerKey} (no invented facts).`
          : `Attested inventor answer added to Disclosure KG under ${answerKey}.`,
      });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Answer submission failed." });
    } finally {
      setBusy(false);
    }
  }

  const nodes = kg?.document?.nodes ?? [];
  const edges = kg?.document?.edges ?? [];
  const hypotheses = (kg?.document?.hypotheses ?? []).filter((h) => h.status === "quarantined" || !h.status);
  const latestExtract = workflows.find((w) => w.phase === "disclosure_extract");

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Stage 2 of 6 · Disclosure & Provenance Knowledge Graph"
        title={
          <>
            Upload notes <em>& verify your KG.</em>
          </>
        }
        lead="Every claim element and specification paragraph must trace back to an approved Disclosure KG node. AI hypotheses stay quarantined until a human explicitly accepts, edits, or rejects them."
        actions={
          <Link href={`/matters/${matterId}/claims`} className="ps-btn ps-btn-primary">
            Continue to Stage 3: Claims →
          </Link>
        }
      />

      {needsAccountSetup && (
        <Callout tone="warn" title="Account jurisdiction & UPL acknowledgment required before uploading disclosures">
          Patent Studio enforces US-only processing and UPL click-through before storing inventor disclosures.{" "}
          <Link href="/onboarding" style={{ fontWeight: 700 }}>
            Complete 2-minute Guided Setup →
          </Link>
        </Callout>
      )}

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      <div className="ps-grid-2">
        <Card
          title="1. Upload or Paste Inventor Notes"
          subtitle="Plain text or Markdown disclosures are hashed and indexed for span-anchored extraction."
          action={
            <button
              type="button"
              className="ps-btn ps-btn-sm"
              onClick={() => {
                setFilename("moon-sorter-disclosure.txt");
                setContentText(SAMPLE_DISCLOSURE);
              }}
            >
              Insert Sample Disclosure
            </button>
          }
        >
          <div className="ps-grid-2">
            <label className="ps-field">
              <span className="ps-label">Filename</span>
              <input className="ps-input" value={filename} onChange={(e) => setFilename(e.target.value)} />
            </label>
            <label className="ps-field">
              <span className="ps-label">Or choose .txt / .md file</span>
              <input type="file" accept=".txt,.md,text/plain,text/markdown" className="ps-input" onChange={handleFileSelect} />
            </label>
          </div>
          <label className="ps-field">
            <span className="ps-label">Inventor Disclosure Text</span>
            <textarea
              className="ps-textarea"
              rows={6}
              placeholder="Describe the system components, control loop, measurements, thresholds, and alternative embodiments…"
              value={contentText}
              onChange={(e) => setContentText(e.target.value)}
            />
          </label>
          <div className="ps-row-between">
            <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={uploadNotes}>
              {busy ? "Saving…" : "Upload Disclosure Note"}
            </button>
            <button
              type="button"
              className="ps-btn"
              disabled={busy || uploads.length === 0}
              onClick={runExtraction}
            >
              {polling ? "Worker Extracting KG…" : "Extract Knowledge Graph (Worker)"}
            </button>
          </div>
        </Card>

        <Card
          title={`Uploaded Sources (${uploads.length})`}
          subtitle="Source documents bound to this matter's provenance ledger."
          action={
            latestExtract && (
              <Badge tone={latestExtract.status === "completed" ? "ok" : latestExtract.status === "failed" ? "error" : "info"}>
                Worker: {latestExtract.status}
              </Badge>
            )
          }
        >
          {uploads.length === 0 ? (
            <EmptyState
              title="No disclosure documents yet"
              description="Paste your inventor notes on the left (or click 'Insert Sample Disclosure') and upload to begin."
            />
          ) : (
            <div className="ps-stack-sm">
              {uploads.map((u) => (
                <div key={u.uploadId} className="ps-card ps-card-tint" style={{ padding: "0.85rem" }}>
                  <div className="ps-row-between">
                    <strong>{u.filename}</strong>
                    <Badge tone={u.extractionStatus === "extracted" ? "ok" : "neutral"}>{u.extractionStatus}</Badge>
                  </div>
                  <p className="ps-small ps-muted">
                    {u.byteSize} bytes · SHA-256 <span className="ps-mono">{u.contentSha256.slice(0, 12)}</span> ·{" "}
                    {formatShortDateTime(u.createdAt)}
                  </p>
                  {u.previewText && <p className="ps-small" style={{ marginTop: "0.3rem" }}>{u.previewText}…</p>}
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      {hypotheses.length > 0 && (
        <Card
          title={`Quarantined AI Hypotheses (${hypotheses.length})`}
          subtitle="Hypotheses cannot ground claims or specifications until a human explicitly accepts or rejects each one."
          tint
        >
          <div className="ps-stack-sm">
            {hypotheses.map((h) => (
              <div key={h.id} className="ps-card" style={{ padding: "1rem" }}>
                <div className="ps-row-between">
                  <div className="ps-row">
                    <span className="ps-chip">{h.id}</span>
                    <Badge tone="warn">MODEL_HYPOTHESIS · QUARANTINED</Badge>
                    <strong>{h.label}</strong>
                  </div>
                  <div className="ps-row">
                    <button
                      type="button"
                      className="ps-btn ps-btn-sm ps-btn-primary"
                      disabled={busy}
                      onClick={() => decideHypothesis(h.id, "accept")}
                    >
                      Accept into KG
                    </button>
                    <button
                      type="button"
                      className="ps-btn ps-btn-sm ps-btn-danger"
                      disabled={busy}
                      onClick={() => decideHypothesis(h.id, "reject")}
                    >
                      Reject
                    </button>
                  </div>
                </div>
                <p className="ps-small" style={{ marginTop: "0.45rem" }}>{h.description}</p>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card
        title={`Provenance Knowledge Graph (${nodes.length} nodes · ${edges.length} edges)`}
        subtitle={
          kg?.revisionHash
            ? `Immutable revision hash ${kg.revisionHash.slice(0, 16)}… · Eligible nodes: ${kg.eligibleLinkCount}`
            : "Run 'Extract Knowledge Graph (Worker)' above after uploading at least one disclosure."
        }
        action={
          kg?.revisionId ? (
            <Badge tone={kg.exportBlocked ? "warn" : "ok"}>
              {kg.exportBlocked ? "Export Gate: Needs Review" : "KG Eligible for Claims ✓"}
            </Badge>
          ) : (
            <Badge tone="neutral">No KG Yet</Badge>
          )
        }
      >
        {nodes.length === 0 ? (
          <EmptyState
            title="Knowledge Graph not extracted yet"
            description="Upload a disclosure note and click 'Extract Knowledge Graph (Worker)' to populate span-anchored technical nodes."
            action={
              uploads.length > 0 ? (
                <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={runExtraction}>
                  Extract Knowledge Graph Now
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Knowledge Graph nodes">
            <table className="ps-table">
              <thead>
                <tr>
                  <th>Node ID</th>
                  <th>Type</th>
                  <th>Provenance</th>
                  <th>Label & Grounded Detail</th>
                  <th>Source Span</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((n) => (
                  <tr key={n.id}>
                    <td className="ps-mono"><strong>{n.id}</strong></td>
                    <td><span className="ps-chip">{n.type}</span></td>
                    <td>
                      <Badge tone={n.provenance === "MODEL_HYPOTHESIS" ? "warn" : "ok"}>{n.provenance}</Badge>
                    </td>
                    <td>
                      <strong>{n.label}</strong>
                      <div className="ps-small ps-muted">{n.description}</div>
                    </td>
                    <td className="ps-mono ps-small">
                      {n.anchor?.sourceId ? `${n.anchor.sourceId} [${n.anchor.start ?? 0}..${n.anchor.end ?? 0}]` : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card
        title="Gap-Driven Inventor Interview"
        subtitle="Fill missing enablement parameters, alternatives, or observability details — or mark 'I don't know' without hallucinating."
        action={
          <button
            type="button"
            className="ps-btn ps-btn-sm"
            disabled={busy || nodes.length === 0}
            onClick={startInterview}
          >
            {interviewSessionId ? "Refresh Gap Questions" : "Start Gap Interview"}
          </button>
        }
      >
        {interviewSessionId ? (
          <div className="ps-stack-sm">
            {interviewQuestions.length > 0 && (
              <div className="ps-callout ps-callout-info">
                <strong>Targeted Checklist Prompts</strong>
                <ul style={{ margin: "0.3rem 0 0", paddingLeft: "1.2rem" }}>
                  {interviewQuestions.slice(0, 5).map((q) => (
                    <li key={q.checklistKey}>
                      <span className="ps-mono">{q.checklistKey}</span>: {q.prompt}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="ps-grid-2">
              <label className="ps-field">
                <span className="ps-label">Checklist Topic</span>
                <select className="ps-select" value={answerKey} onChange={(e) => setAnswerKey(e.target.value)}>
                  <option value="parameters_thresholds">Parameters & Thresholds</option>
                  <option value="worked_embodiment">Worked Embodiment</option>
                  <option value="alternatives">Alternative Embodiments</option>
                  <option value="technical_effect">Technical Effect</option>
                  <option value="observability_artifacts">Observability Artifacts</option>
                  <option value="glossary_terms">Glossary Terms</option>
                </select>
              </label>
              <label className="ps-field">
                <span className="ps-label">Inventor-Attested Answer</span>
                <input
                  className="ps-input"
                  placeholder="e.g., Operating pressure is maintained at 1.8 bar ± 0.1 bar."
                  value={answerText}
                  onChange={(e) => setAnswerText(e.target.value)}
                />
              </label>
            </div>
            <div className="ps-row">
              <button type="button" className="ps-btn ps-btn-sm ps-btn-primary" disabled={busy} onClick={() => submitInterviewAnswer(false)}>
                Save Attested Answer to KG
              </button>
              <button type="button" className="ps-btn ps-btn-sm" disabled={busy} onClick={() => submitInterviewAnswer(true)}>
                Mark “I Don’t Know” (Log Gap)
              </button>
            </div>
          </div>
        ) : (
          <p className="ps-small ps-muted">
            Once your Knowledge Graph is extracted, start a targeted gap interview to add inventor-attested parameters,
            alternatives, or definitions before moving to claims.
          </p>
        )}

        <div className="ps-row-between" style={{ paddingTop: "0.5rem", borderTop: "1px solid var(--rule)" }}>
          <Link href={`/matters/${matterId}/compliance`} className="ps-btn">
            ← Stage 1: Compliance
          </Link>
          <Link href={`/matters/${matterId}/claims`} className="ps-btn ps-btn-primary">
            Continue to Stage 3: Claims & Freeze →
          </Link>
        </div>
      </Card>
    </div>
  );
}
