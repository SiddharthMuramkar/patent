"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { SAMPLE_DISCLOSURE } from "../../../../src/sample-matter";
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
  nodeType?: string;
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
  interview?: InterviewState | null;
};

type InterviewQuestion = { checklistKey: string; text: string; blocking?: boolean };
type InterviewState = {
  sessionId: string;
  status: string;
  questions?: InterviewQuestion[];
  exitState?: { blockingItems?: Array<{ key: string; question: string }>; openGaps?: Array<{ gapId: string; checklistKey: string; description: string }> };
};

const compoundParts: Record<string, Array<{ key: string; label: string }>> = {
  problem_field: [{ key: "problem", label: "Technical problem" }, { key: "field", label: "Technical field" }],
  sequence: [{ key: "firstStep", label: "First step" }, { key: "nextStep", label: "Next step" }],
  architecture_data_flow: [{ key: "component", label: "Component or subsystem" }, { key: "dataFlow", label: "Data or signal flow" }],
};

type WorkflowCmd = {
  commandId: string;
  phase: string;
  status: string;
  lastError: string | null;
  updatedAt: string | null;
};

export function DisclosureStage({ matterId, isSample }: { matterId: string; isSample: boolean }) {
  const router = useRouter();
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
  const [interview, setInterview] = useState<InterviewState | null>(null);
  const [answerKey, setAnswerKey] = useState("");
  const [answerText, setAnswerText] = useState("");
  const [answerParts, setAnswerParts] = useState<Record<string, string>>({});
  const [editingHypothesis, setEditingHypothesis] = useState<{ id: string; label: string; description: string } | null>(null);
  const interviewSessionId = interview?.sessionId;
  const interviewQuestions = interview?.questions ?? [];

  const updateInterview = useCallback((state: InterviewState) => {
    setInterview(state);
    setAnswerKey((state.questions ?? [])[0]?.checklistKey ?? "");
    setAnswerText("");
    setAnswerParts({});
  }, []);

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
      const state = (await dRes.json()) as DisclosureState;
      setKg(state);
      if (state.interview) {
        setInterview(state.interview);
        setAnswerKey((key) => key || state.interview?.questions?.[0]?.checklistKey || "");
      }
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
    void loadAll().catch(() => setNotice({ tone: "error", text: "Unable to load the disclosure. Refresh to retry." }));
  }, [loadAll]);

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error("Choose a text or Markdown file smaller than 2 MB.");
      setFilename(file.name);
      setContentText(await file.text());
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Unable to read the file." });
    }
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

  async function decideHypothesis(hypothesisId: string, decision: "accept" | "reject" | "edit") {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/disclosure`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(interviewSessionId && interview?.status !== "advanced" ? {
          action: "answer_interview", sessionId: interviewSessionId,
          hypothesisDecisions: [{ hypothesisId, decision, edited: decision === "edit" ? editingHypothesis : undefined }],
        } : {
          action: "decide_hypothesis", hypothesisId, decision,
          edited: decision === "edit" ? editingHypothesis : undefined,
          reason: decision === "reject" ? "Rejected during Stage 2 review" : "Inventor verified in Stage 2 review",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not record hypothesis decision.");
      await loadAll();
      if (data.sessionId) updateInterview(data as InterviewState);
      setEditingHypothesis(null);
      setNotice({ tone: "ok", text: decision === "reject" ? "Hypothesis rejected." : "Inventor-confirmed detail added to the disclosure." });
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
      updateInterview(data as InterviewState);
      const qs = Array.isArray(data.questions) ? data.questions : [];
      setNotice({ tone: "ok", text: qs.length ? `Interview started (${qs.length} targeted questions).` : "No additional interview questions. Review any proposals or confirm the disclosure." });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Interview failed." });
    } finally {
      setBusy(false);
    }
  }

  async function submitInterviewAnswer(unknown = false) {
    if (!interviewSessionId) return;
    const fields = compoundParts[answerKey];
    if (!unknown && (fields ? fields.some(({ key }) => !answerParts[key]?.trim()) : !answerText.trim())) {
      setNotice({ tone: "error", text: "Complete the technical answer, or choose ‘I don’t know’ to record a gap." });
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
            : [{ checklistKey: answerKey, ...(fields ? { parts: Object.fromEntries(fields.map(({ key }) => [key, answerParts[key].trim()])) } : { text: answerText.trim() }) }],
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not record interview answer.");
      await loadAll();
      updateInterview(data as InterviewState);
      setNotice({
        tone: "ok",
        text: unknown ? "Recorded a gap. You can answer it later; unsupported content remains blocked."
          : "Inventor-attested answer saved.",
      });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Answer submission failed." });
    } finally {
      setBusy(false);
    }
  }

  async function confirmAdvance() {
    if (!interviewSessionId) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/disclosure`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "confirm_advance", sessionId: interviewSessionId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.advanced !== true) throw new Error(data.message || data.error || "Outstanding mandatory gaps must be resolved before confirmation.");
      updateInterview({ ...data, questions: [] });
      router.push(`/matters/${matterId}/claims`);
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Could not confirm the disclosure." });
    } finally { setBusy(false); }
  }

  const nodes = kg?.document?.nodes ?? [];
  const edges = kg?.document?.edges ?? [];
  const hypotheses = (kg?.document?.hypotheses ?? []).filter((h) => h.status === "pending" || h.status === "quarantined" || !h.status);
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
          action={isSample && (
            <button type="button" className="ps-btn ps-btn-sm" onClick={() => {
              setFilename("moon-sorter-disclosure.txt");
              setContentText(SAMPLE_DISCLOSURE);
            }}>Insert Sample Disclosure</button>
          )}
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
              description="Paste your inventor notes or choose a plain-text file, then upload to begin."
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
                    <button type="button" className="ps-btn ps-btn-sm" disabled={busy} onClick={() => setEditingHypothesis({ id: h.id, label: h.label, description: h.description })}>Edit proposal</button>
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
                {editingHypothesis?.id === h.id && <div className="ps-stack-sm">
                  <label className="ps-field"><span className="ps-label">Verified label</span><input className="ps-input" value={editingHypothesis.label} onChange={(e) => setEditingHypothesis({ ...editingHypothesis, label: e.target.value })}/></label>
                  <label className="ps-field"><span className="ps-label">Verified description</span><textarea className="ps-textarea" value={editingHypothesis.description} onChange={(e) => setEditingHypothesis({ ...editingHypothesis, description: e.target.value })}/></label>
                  <div className="ps-row"><button type="button" className="ps-btn ps-btn-primary" disabled={busy || !editingHypothesis.label.trim() || !editingHypothesis.description.trim()} onClick={() => decideHypothesis(h.id, "edit")}>Confirm edited facts</button><button type="button" className="ps-btn" onClick={() => setEditingHypothesis(null)}>Cancel</button></div>
                </div>}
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
            {interviewSessionId ? "Start New Gap Interview" : "Start Gap Interview"}
          </button>
        }
      >
        {interviewSessionId ? (
          <div className="ps-stack-sm">
            {interview?.status === "advanced" ? <Callout tone="ok" title="Disclosure confirmed">Continue to claims.</Callout> : <>
              {interviewQuestions.length > 0 && <div className="ps-stack-sm">
                <p className="ps-label">Choose a question to answer</p>
                {interviewQuestions.map((q) => <button key={q.checklistKey} type="button" aria-pressed={answerKey === q.checklistKey} className={answerKey === q.checklistKey ? "ps-btn ps-btn-primary" : "ps-btn"} style={{ whiteSpace: "normal", textAlign: "left", justifyContent: "start" }} onClick={() => { setAnswerKey(q.checklistKey); setAnswerText(""); setAnswerParts({}); }}>{q.text}{q.blocking ? " (required)" : ""}</button>)}
              </div>}
              {(kg?.gaps ?? []).filter((g) => g.status === "open").map((g) => <Callout key={g.gapId} tone="warn" title="Unanswered technical detail">{g.description}<div className="ps-row"><button type="button" className="ps-btn ps-btn-sm" onClick={() => { setAnswerKey(g.checklistKey); setAnswerText(""); setAnswerParts({}); }}>Answer this gap</button></div></Callout>)}
              {answerKey && <div className="ps-stack-sm">
                {compoundParts[answerKey] ? compoundParts[answerKey].map(({ key, label }) => <label className="ps-field" key={key}><span className="ps-label">{label}</span><textarea rows={3} className="ps-textarea" value={answerParts[key] ?? ""} onChange={(e) => setAnswerParts((prev) => ({ ...prev, [key]: e.target.value }))}/></label>) : <label className="ps-field"><span className="ps-label">Inventor-attested answer</span><textarea rows={4} className="ps-textarea" value={answerText} onChange={(e) => setAnswerText(e.target.value)}/></label>}
                <div className="ps-row">
                  <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={() => submitInterviewAnswer(false)}>Save Attested Answer to KG</button>
                  <button type="button" className="ps-btn" disabled={busy} onClick={() => submitInterviewAnswer(true)}>I don't know — record a gap</button>
                </div>
              </div>}
              {interview?.status === "ready_to_advance" && <Callout tone="ok" title="Ready to confirm">The required interview answers have been recorded. Verify the disclosure above before continuing.</Callout>}
              <button type="button" className="ps-btn ps-btn-primary" disabled={busy || hypotheses.length > 0 || (interview?.exitState?.blockingItems?.length ?? 0) > 0 || (kg?.gaps ?? []).some((g) => g.status === "open") || interviewQuestions.some((q) => q.blocking)} onClick={confirmAdvance}>Confirm Disclosure & Continue to Claims →</button>
            </>}
          </div>
        ) : (
          <p className="ps-small ps-muted">After extracting your disclosure, start the interview to fill technical gaps before moving to claims.</p>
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
