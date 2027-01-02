"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader, formatShortDateTime } from "../../../components/ui";

type SpecParagraph = {
  paragraphId?: string;
  number?: string;
  paragraphNumber?: string;
  text: string;
  evidenceRefs?: string[];
  figureRefs?: string[];
};

type SpecSection = {
  slotId: string;
  kind: string;
  heading: string;
  paragraphs: SpecParagraph[];
};

type DraftDeskPayload = {
  matterId: string;
  tenantKind: "personal" | "firm";
  latestClaimRevision: {
    revisionId: string;
    revisionNumber: number;
    status: string;
    isFrozen: boolean;
    contentHash: string;
  } | null;
  latestKgRevision: {
    revisionId: string;
    document?: {
      nodes?: Array<{ id: string; type: string; label: string; description: string; provenance: string }>;
    };
  } | null;
  latestSpec: {
    specRevisionId: string;
    status: string;
    contentHash: string;
    createdAt: string | null;
    assembly?: { sections?: SpecSection[] };
  } | null;
  slots: Array<{ slotId: string; kind: string; heading: string; status: string }>;
  latestReport: {
    reportId: string;
    runId: string;
    stage: string;
    verdict: string;
    blocked: boolean;
    report?: {
      rubrics?: Record<string, { score?: number; judgeScores?: number[]; band?: string; verdict?: string; threshold?: number; findings?: unknown[] }>;
      judges?: Array<{ axis?: string; score?: number; passed?: boolean; tier?: string; family?: string; judgeKind?: string }>;
      axes?: Array<{ axis: string; score?: number; passed?: boolean; tier?: string }>;
      summary?: Record<string, unknown>;
    };
    createdAt: string | null;
  } | null;
  findings: Array<{
    runId: string;
    signatureKey: string;
    ruleId: string;
    targetId: string;
    code: string;
    status: string;
    waiverId: string | null;
  }>;
  runs: Array<{
    runId: string;
    status: string;
    currentRound: number;
    escalationCode: string | null;
    costUsed: number;
  }>;
  waivers: Array<{
    waiverId: string;
    axis: string;
    tier: string;
    jurisdiction: string;
    mode: string;
    verifiedPractitioner: boolean;
    reason: string;
    createdAt: string | null;
  }>;
  workflows: Array<{
    commandId: string;
    phase: string;
    status: string;
    lastError: string | null;
  }>;
};

const RUBRIC_AXES = [
  { key: "detectability", label: "Detectability" },
  { key: "divided_infringement", label: "Divided Infringement" },
  { key: "eligibility", label: "Subject-Matter Eligibility" },
  { key: "enablement", label: "Enablement & Written Description" },
  { key: "anti_parroting", label: "Anti-Parroting Grounding" },
] as const;

export function DraftStage({ matterId }: { matterId: string }) {
  const [desk, setDesk] = useState<DraftDeskPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "warn" | "info"; text: string } | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  // Inline slot editing state
  const [editingSlotId, setEditingSlotId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [editEvidenceRefs, setEditEvidenceRefs] = useState<string[]>([]);

  // Soft-tier waiver form (matches patent.record_soft_tier_waiver contract)
  const [waiverAxis, setWaiverAxis] = useState<"detectability" | "eligibility_101_3k">("detectability");
  const waiverTier = waiverAxis === "detectability" ? "detectability_soft" : "eligibility_101_3k_soft";
  const [waiverJurisdiction, setWaiverJurisdiction] = useState<"US" | "IN">("US");
  const [waiverReason, setWaiverReason] = useState("");

  const loadDesk = useCallback(async () => {
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/draft`);
      if (!res.ok) throw new Error("Could not load the draft workspace.");
      const updated = (await res.json()) as DraftDeskPayload;
      setDesk(updated);
      return updated;
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Could not load the draft." });
      return null;
    } finally {
      setLoading(false);
    }
  }, [matterId]);

  useEffect(() => {
    void loadDesk();
  }, [loadDesk]);

  const kgNodeMap = useMemo(() => {
    const map = new Map<string, { id: string; type: string; label: string; description: string; provenance: string }>();
    for (const n of desk?.latestKgRevision?.document?.nodes ?? []) {
      map.set(n.id, n);
    }
    return map;
  }, [desk]);

  const slotStatusMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of desk?.slots ?? []) {
      map.set(s.slotId, s.status);
    }
    return map;
  }, [desk]);

  async function dispatchDraftAction(action: "start_draft" | "reverify") {
    setBusy(true);
    setNotice({
      tone: "info",
      text:
        action === "start_draft"
          ? "Enqueuing grounded specification drafting + 5-axis verification to the Python worker…"
          : "Enqueuing 5-axis re-verification run to the Python worker…",
    });
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/draft`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          ...(action === "start_draft" && desk?.latestClaimRevision
            ? { claimRevisionId: desk.latestClaimRevision.revisionId }
            : {}),
          ...(action === "reverify" && desk?.latestSpec
            ? { specRevisionId: desk.latestSpec.specRevisionId }
            : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not dispatch drafting workflow.");
      const commandId = data.commandId as string;
      setPolling(true);

      let completed = false;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const wRes = await fetch(`/api/tenancy/matters/${matterId}/workflows`);
        if (!wRes.ok) continue;
        const wData = await wRes.json();
        const cmd = (wData.commands ?? []).find((c: { commandId: string }) => c.commandId === commandId);
        if (cmd?.status === "completed") {
          completed = true;
          break;
        }
        if (cmd?.status === "failed") {
          throw new Error(cmd.lastError || "Worker drafting run failed.");
        }
      }
      const updated = await loadDesk();
      const passed = updated?.latestReport?.verdict === "PASS" && !updated?.latestReport?.blocked;
      setNotice(completed ? {
        tone: passed ? "ok" : "warn",
        text: passed && action === "start_draft"
          ? "Grounded specification assembled and verified across all 5 Layer 2 rubric axes!"
          : passed ? "Re-verification completed. Review the updated findings and rubric scores."
            : "Verification completed with outstanding findings. Review the scorecard before exporting.",
      } : { tone: "warn", text: "Drafting remains queued. Return to this page to see the latest status." });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Workflow error." });
    } finally {
      setPolling(false);
      setBusy(false);
    }
  }

  function startEditSlot(section: SpecSection) {
    setEditingSlotId(section.slotId);
    setEditText(section.paragraphs.map((p) => p.text).join("\n\n"));
    const refs = new Set<string>();
    for (const p of section.paragraphs) {
      for (const r of p.evidenceRefs ?? []) refs.add(r);
    }
    setEditEvidenceRefs(Array.from(refs));
  }

  async function saveSlotEdit(slotId: string) {
    const chunks = editText
      .split(/\n{2,}/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (chunks.length === 0) {
      setNotice({ tone: "error", text: "Enter at least one grounded paragraph." });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/draft`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "edit_slot",
          slotId,
          paragraphs: chunks.map((text) => ({ text, evidenceRefs: editEvidenceRefs })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save slot edit.");
      setEditingSlotId(null);
      await loadDesk();
      setNotice({
        tone: "info",
        text: `Saved inline edit to ${slotId}. Claim Freeze remained intact; verification is pending.`,
      });
      if (data.commandId) {
        setPolling(true);
        for (let attempt = 0; attempt < 60; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          const response = await fetch(`/api/tenancy/matters/${matterId}/workflows`);
          if (!response.ok) continue;
          const payload = await response.json();
          const command = (payload.commands ?? []).find((c: { commandId: string }) => c.commandId === data.commandId);
          if (command?.status === "failed") throw new Error(command.lastError || "The edit was saved but verification failed.");
          if (command?.status === "completed") {
            await loadDesk();
            setNotice({ tone: "ok", text: "Claim Freeze remained intact. Verification finished; review the updated scorecard." });
            break;
          }
        }
      }
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Edit failed." });
    } finally {
      setPolling(false);
      setBusy(false);
    }
  }

  async function submitWaiver() {
    const runId = desk?.latestReport?.runId ?? desk?.runs[0]?.runId;
    if (!runId) {
      setNotice({ tone: "error", text: "Run specification drafting & verification before recording a waiver." });
      return;
    }
    if (!waiverReason.trim()) {
      setNotice({ tone: "error", text: "Provide an explicit rationale for this soft-tier waiver." });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/draft`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "record_waiver",
          runId,
          axis: waiverAxis,
          tier: waiverTier,
          jurisdiction: waiverJurisdiction,
          reason: waiverReason.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Waiver rejected by authority policy.");
      setWaiverReason("");
      await loadDesk();
      setNotice({ tone: "ok", text: "Audited soft-tier waiver recorded in Postgres." });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Waiver failed." });
    } finally {
      setBusy(false);
    }
  }

  const sections = desk?.latestSpec?.assembly?.sections ?? [];
  const selectedNode = selectedNodeId ? kgNodeMap.get(selectedNodeId) : null;
  const claimFrozen = Boolean(desk?.latestClaimRevision?.isFrozen);

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Stage 4 of 6 · Grounded Specification & 5-Axis Review Desk"
        title={
          <>
            Review the draft <em>against its sources.</em>
          </>
        }
        lead="Inspect every numbered specification paragraph alongside its KG provenance chips, edit slots inline without breaking your frozen claims, and evaluate cross-family 5-axis rubric scores."
        actions={
          <>
            <button
              type="button"
              className="ps-btn ps-btn-primary"
              disabled={busy || !claimFrozen}
              onClick={() => dispatchDraftAction("start_draft")}
            >
              {polling ? "Worker Running…" : desk?.latestSpec ? "Re-Generate Draft (Worker)" : "Generate Grounded Draft (Worker)"}
            </button>
            {desk?.latestSpec && (
              <button
                type="button"
                className="ps-btn"
                disabled={busy}
                onClick={() => dispatchDraftAction("reverify")}
              >
                Re-Run 5-Axis Verification
              </button>
            )}
          </>
        }
      />

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      {!loading && !claimFrozen && (
        <Callout tone="warn" title="Freeze your claims in Stage 3 first">
          Specification drafting requires an immutable, human-frozen Claim Revision so every paragraph aligns with
          frozen claim elements.{" "}
          <Link href={`/matters/${matterId}/claims`} style={{ fontWeight: 700 }}>
            Go to Stage 3: Claims & Freeze →
          </Link>
        </Callout>
      )}

      <div className="ps-split">
        {/* Left column: Grounded Specification */}
        <div className="ps-stack">
          {selectedNode && (
            <Callout tone="info" title={`Provenance Inspector · ${selectedNode.id} (${selectedNode.type})`}>
              <strong>{selectedNode.label}</strong> — {selectedNode.description}{" "}
              <span className="ps-badge ps-badge-ok">{selectedNode.provenance}</span>
              <div style={{ marginTop: "0.4rem" }}>
                <button type="button" className="ps-btn ps-btn-sm" onClick={() => setSelectedNodeId(null)}>
                  Dismiss Inspector
                </button>
              </div>
            </Callout>
          )}

          {sections.length === 0 ? (
            <Card title="Specification Assembly">
              <EmptyState
                title="No specification draft assembled yet"
                description="Once claims are frozen in Stage 3, click 'Generate Grounded Draft (Worker)' above to run multi-slot grounded drafting and 5-axis verification."
                action={
                  claimFrozen ? (
                    <button
                      type="button"
                      className="ps-btn ps-btn-primary"
                      disabled={busy}
                      onClick={() => dispatchDraftAction("start_draft")}
                    >
                      Generate Grounded Draft Now
                    </button>
                  ) : (
                    <Link href={`/matters/${matterId}/claims`} className="ps-btn ps-btn-primary">
                      Open Stage 3: Freeze Claims →
                    </Link>
                  )
                }
              />
            </Card>
          ) : (
            sections.map((section) => {
              const slotStatus = slotStatusMap.get(section.slotId) ?? "draft";
              const isEditing = editingSlotId === section.slotId;
              return (
                <Card
                  key={section.slotId}
                  title={section.heading}
                  subtitle={`Slot ${section.slotId} · ${section.kind}`}
                  action={
                    <div className="ps-row">
                      <Badge tone={slotStatus === "accepted" ? "ok" : slotStatus === "needs_reverify" ? "warn" : "neutral"}>
                        {slotStatus}
                      </Badge>
                      {!isEditing && (
                        <button
                          type="button"
                          className="ps-btn ps-btn-sm"
                          onClick={() => startEditSlot(section)}
                        >
                          Edit Slot
                        </button>
                      )}
                    </div>
                  }
                >
                  {isEditing ? (
                    <div className="ps-stack-sm">
                      <label className="ps-field">
                        <span className="ps-label">Paragraph text (separate paragraphs with a blank line)</span>
                        <textarea
                          className="ps-textarea"
                          rows={6}
                          value={editText}
                          onChange={(e) => setEditText(e.target.value)}
                        />
                      </label>
                      <div className="ps-stack-sm">
                        <span className="ps-label ps-small">Grounded KG Node Links (required)</span>
                        <div className="ps-row">
                          {Array.from(kgNodeMap.values())
                            .filter((n) => n.provenance !== "MODEL_HYPOTHESIS")
                            .slice(0, 8)
                            .map((node) => {
                              const active = editEvidenceRefs.includes(node.id);
                              return (
                                <button
                                  key={node.id}
                                  type="button"
                                  className={active ? "ps-chip ps-chip-active" : "ps-chip"}
                                  style={{ minBlockSize: "2rem" }}
                                  onClick={() =>
                                    setEditEvidenceRefs((prev) =>
                                      prev.includes(node.id)
                                        ? prev.length > 1
                                          ? prev.filter((x) => x !== node.id)
                                          : prev
                                        : [...prev, node.id],
                                    )
                                  }
                                >
                                  {active ? "✓ " : "+ "}
                                  {node.id}
                                </button>
                              );
                            })}
                        </div>
                      </div>
                      <div className="ps-row">
                        <button
                          type="button"
                          className="ps-btn ps-btn-sm ps-btn-primary"
                          disabled={busy}
                          onClick={() => saveSlotEdit(section.slotId)}
                        >
                          Save Grounded Edit
                        </button>
                        <button
                          type="button"
                          className="ps-btn ps-btn-sm"
                          onClick={() => setEditingSlotId(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="ps-stack-sm">
                      {section.paragraphs.map((para, idx) => (
                        <div
                          key={para.paragraphId ?? idx}
                          style={{
                            paddingBottom: "0.75rem",
                            borderBottom: idx < section.paragraphs.length - 1 ? "1px solid var(--rule)" : "none",
                          }}
                        >
                          <p style={{ lineHeight: 1.65 }}>
                            {(para.number ?? para.paragraphNumber) && (
                              <strong className="ps-mono" style={{ color: "var(--accent)", marginRight: "0.45rem" }}>
                                {para.number ?? para.paragraphNumber}
                              </strong>
                            )}
                            {para.text}
                          </p>
                          {(para.evidenceRefs?.length ?? 0) > 0 && (
                            <div className="ps-row" style={{ marginTop: "0.4rem" }}>
                              {para.evidenceRefs!.map((refId) => (
                                <button
                                  key={refId}
                                  type="button"
                                  className={selectedNodeId === refId ? "ps-chip ps-chip-active" : "ps-chip"}
                                  style={{ minBlockSize: "1.9rem" }}
                                  onClick={() => setSelectedNodeId(refId)}
                                >
                                  Source: {refId}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </Card>
              );
            })
          )}
        </div>

        {/* Right sticky column: 5-Axis Rubric Scorecard, Findings & Waivers */}
        <aside className="ps-sticky-pane ps-stack" aria-label="Verification scorecard and findings">
          <Card
            title="5-Axis Layer 2 Rubric Scorecard"
            subtitle={
              desk?.latestReport
                ? `Run ${desk.latestReport.runId.slice(0, 8)} · ${formatShortDateTime(desk.latestReport.createdAt)}`
                : "Cross-family two-judge verification runs automatically with draft generation."
            }
            action={
              desk?.latestReport ? (
                <Badge tone={desk.latestReport.blocked ? "warn" : "ok"}>
                  {desk.latestReport.verdict}
                </Badge>
              ) : (
                <Badge tone="neutral">Pending</Badge>
              )
            }
          >
            <div className="ps-stack-sm">
              {RUBRIC_AXES.map((axis) => {
                const rubrics = desk?.latestReport?.report?.rubrics;
                const entry = rubrics?.[axis.key];
                const matchingJudges = (desk?.latestReport?.report?.judges ?? []).filter(
                  (j) => j.axis === axis.key,
                );
                const minJudgeScore =
                  matchingJudges.length > 0
                    ? Math.min(
                        ...matchingJudges
                          .map((j) => j.score)
                          .filter((s): s is number => typeof s === "number"),
                      )
                    : null;
                const score =
                  typeof entry?.score === "number"
                    ? entry.score
                    : Number.isFinite(minJudgeScore) && minJudgeScore !== null
                      ? minJudgeScore
                      : null;
                const allJudgesPassed =
                  matchingJudges.length > 0 && matchingJudges.every((j) => j.passed !== false);
                const verdict =
                  entry?.verdict ??
                  (matchingJudges.length > 0
                    ? allJudgesPassed
                      ? "pass"
                      : "soft_block"
                    : desk?.latestReport
                      ? "evaluated"
                      : "pending");
                const judgeCount =
                  Array.isArray(entry?.judgeScores) && entry.judgeScores.length > 0
                    ? entry.judgeScores.length
                    : matchingJudges.length;
                return (
                  <div key={axis.key} className="ps-row-between" style={{ padding: "0.45rem 0", borderBottom: "1px solid var(--rule)" }}>
                    <div>
                      <strong className="ps-small">{axis.label}</strong>
                      <div className="ps-mono ps-small ps-muted">
                        {axis.key}
                        {judgeCount > 0 ? ` · ${judgeCount} judges` : ""}
                      </div>
                    </div>
                    <div className="ps-row">
                      {score !== null && <span className="ps-mono"><strong>{score.toFixed(2)}</strong></span>}
                      <Badge tone={verdict === "pass" ? "ok" : verdict === "hard_block" ? "error" : verdict === "soft_block" ? "warn" : "neutral"}>
                        {verdict}
                      </Badge>
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>

          <Card title={`Canonical Findings (${desk?.findings.length ?? 0})`}>
            {(desk?.findings.length ?? 0) === 0 ? (
              <p className="ps-small ps-muted">No open or historical findings recorded yet.</p>
            ) : (
              <div className="ps-stack-sm">
                {desk!.findings.slice(0, 12).map((f) => (
                  <div key={`${f.runId}-${f.signatureKey}`} className="ps-card ps-card-tint" style={{ padding: "0.7rem" }}>
                    <div className="ps-row-between">
                      <span className="ps-mono ps-small"><strong>{f.code}</strong></span>
                      <Badge tone={f.status === "resolved" || f.status === "waived" ? "ok" : "warn"}>{f.status}</Badge>
                    </div>
                    <div className="ps-small ps-muted">
                      Rule {f.ruleId} · Target {f.targetId}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card
            title="Soft-Tier Waiver"
            subtitle="Hard statutory or grounding blocks can never be waived. Mode B soft-tier legal waivers require a Verified Practitioner."
          >
            <div className="ps-stack-sm">
              <label className="ps-field">
                <span className="ps-label">Waivable Soft-Tier Rubric Axis</span>
                <select
                  className="ps-select"
                  value={waiverAxis}
                  onChange={(e) => setWaiverAxis(e.target.value as "detectability" | "eligibility_101_3k")}
                >
                  <option value="detectability">Detectability (detectability_soft)</option>
                  <option value="eligibility_101_3k">Subject-Matter Eligibility §101 / §3(k) (eligibility_101_3k_soft)</option>
                </select>
                <span className="ps-help">
                  Divided Infringement, Enablement, and Anti-Parroting are non-waivable statutory/grounding hard blocks.
                </span>
              </label>
              <label className="ps-field">
                <span className="ps-label">Jurisdiction</span>
                <select
                  className="ps-select"
                  value={waiverJurisdiction}
                  onChange={(e) => setWaiverJurisdiction(e.target.value as "US" | "IN")}
                >
                  <option value="US">US</option>
                  <option value="IN">IN</option>
                </select>
              </label>
              <label className="ps-field">
                <span className="ps-label">Audit Rationale</span>
                <textarea
                  className="ps-textarea"
                  rows={2}
                  placeholder="Document why this soft-tier finding is acceptable for review…"
                  value={waiverReason}
                  onChange={(e) => setWaiverReason(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="ps-btn ps-btn-sm"
                disabled={busy || !desk?.latestReport}
                onClick={submitWaiver}
              >
                Record Soft-Tier Waiver
              </button>
              {(desk?.waivers.length ?? 0) > 0 && (
                <div className="ps-stack-sm">
                  {desk!.waivers.map((w) => (
                    <div key={w.waiverId} className="ps-small ps-muted">
                      <Badge tone="ok">{w.tier}</Badge> {w.reason}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Card>

          <div className="ps-row-between">
            <Link href={`/matters/${matterId}/claims`} className="ps-btn">
              ← Stage 3: Claims
            </Link>
            <Link href={`/matters/${matterId}/drawings`} className="ps-btn ps-btn-primary">
              Stage 5: Drawings →
            </Link>
          </div>
        </aside>
      </div>
    </div>
  );
}
