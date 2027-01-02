"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader, formatShortDateTime } from "../../../components/ui";

type DrawingRevision = {
  revisionId: string;
  revisionNumber: number;
  track: "A" | "B";
  profile: "US" | "PCT" | "INDIA";
  status: string;
  irSha256?: string;
  pdfSha256?: string;
  preflight?: { ok?: boolean; pageCount?: number };
  createdAt?: string;
};

type RefNumeral = {
  refId: string;
  numeral: number;
  label?: string;
  canonicalLabel?: string;
  canonical_label?: string;
  figureIds?: string[];
};

const TEMPLATES = [
  { id: "layered_stack", label: "Layered Stack Architecture" },
  { id: "flowchart", label: "Process Flowchart" },
  { id: "block_architecture", label: "System Block Architecture" },
  { id: "sequence_interaction", label: "Sequence Interaction Diagram" },
  { id: "dataflow_pipeline", label: "Data Flow Pipeline" },
  { id: "state_machine", label: "State Machine Diagram" },
] as const;

export function DrawingsStage({ matterId, matterTitle, isSample }: { matterId: string; matterTitle: string; isSample: boolean }) {
  const [revisions, setRevisions] = useState<DrawingRevision[]>([]);
  const [refs, setRefs] = useState<RefNumeral[]>([]);
  const [template, setTemplate] = useState<string>("layered_stack");
  const [profile, setProfile] = useState<"US" | "PCT" | "INDIA">("US");
  const [title, setTitle] = useState(matterTitle);
  const [applicant, setApplicant] = useState(isSample ? "Asha Rao" : "");
  const [nodeLines, setNodeLines] = useState(isSample ? "Feed Ramp\nOptical Sensor\nDiverter Valve\nFelt Stop" : "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "info"; text: string } | null>(null);
  const [handoffInfo, setHandoffInfo] = useState<{ handoffId: string; sheetCount?: number } | null>(null);

  const loadAll = useCallback(async () => {
    const [rRes, refRes] = await Promise.all([
      fetch(`/api/tenancy/matters/${matterId}/drawings`),
      fetch(`/api/tenancy/matters/${matterId}/drawings/references`),
    ]);
    if (rRes.ok) {
      const data = await rRes.json();
      setRevisions(Array.isArray(data) ? data : Array.isArray(data.revisions) ? data.revisions : []);
    }
    if (refRes.ok) {
      const data = await refRes.json();
      setRefs(Array.isArray(data) ? data : Array.isArray(data.references) ? data.references : []);
    }
  }, [matterId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function renderTrackA() {
    const labels = nodeLines
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 6);
    if (labels.length < 2) {
      setNotice({ tone: "error", text: "Provide at least 2 component labels (one per line, max 6 per sheet)." });
      return;
    }
    setBusy(true);
    setNotice({ tone: "info", text: "Rendering formal vector PDF/A-1b figure via Python worker RPC…" });
    try {
      const nodes = labels.map((label, idx) => ({
        id: `n${idx + 1}`,
        label,
        binding: {
          kgNodeIds: [`KG.N${String(idx + 1).padStart(4, "0")}`],
          claimElementIds: [`C1.E${idx + 1}`],
          paragraphAnchors: [`P.${String(idx + 1).padStart(4, "0")}`],
          figureIds: ["FIG.1"],
        },
      }));
      const edges = nodes.slice(0, -1).map((n, idx) => ({ from: n.id, to: nodes[idx + 1].id }));
      const res = await fetch(`/api/tenancy/matters/${matterId}/drawings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          template,
          profile,
          title: title.trim() || matterTitle,
          catchword: (title.trim() || matterTitle).split(/\s+/).slice(0, 2).join(" "),
          applicant: applicant.trim() || "Applicant",
          nodes,
          edges,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || data.code || "Track A drawing render failed.");
      await loadAll();
      setNotice({
        tone: "ok",
        text: `Rendered Track A Revision #${data.revisionNumber} (${profile} profile, PDF/A-1b preflight ${data.preflight?.ok ? "PASS" : "CHECK"}).`,
      });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Drawing render failed." });
    } finally {
      setBusy(false);
    }
  }

  async function generateHandoff(revisionId: string) {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/drawings/${revisionId}/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ notes: "Track B illustrator SVG 1.1 layered handoff" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not create Track B SVG handoff.");
      setHandoffInfo({ handoffId: data.handoffId, sheetCount: data.sheets?.length ?? 1 });
      setNotice({ tone: "ok", text: `Track B SVG 1.1 handoff created (${data.handoffId.slice(0, 8)}).` });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Handoff creation failed." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Stage 5 of 6 · Formal Patent Drawings (Track A & Track B)"
        title={
          <>
            Formal vector figures <em>& reference numerals.</em>
          </>
        }
        lead="Generate pure-vector PDF/A-1b patent figures compliant with USPTO, PCT, and India Rules (no raster uploads), track monotonic REF.#### numerals, or export layered SVG 1.1 handoffs for external illustrators."
        actions={
          <Link href={`/matters/${matterId}/packages`} className="ps-btn ps-btn-primary">
            Continue to Stage 6: Filing Packages →
          </Link>
        }
      />

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      <div className="ps-grid-2">
        <Card
          title="Track A — Automated Vector PDF/A-1b Builder"
          subtitle="Renders rule-checked patent sheets via the isolated Python drawing worker with zero raster inputs."
          tint
        >
          <div className="ps-grid-2">
            <label className="ps-field">
              <span className="ps-label">Diagram Template</span>
              <select className="ps-select" value={template} onChange={(e) => setTemplate(e.target.value)}>
                {TEMPLATES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="ps-field">
              <span className="ps-label">Office Margin & Sheet Profile</span>
              <select
                className="ps-select"
                value={profile}
                onChange={(e) => setProfile(e.target.value as "US" | "PCT" | "INDIA")}
              >
                <option value="US">US — USPTO 37 CFR §1.84 (Letter)</option>
                <option value="PCT">PCT — Rule 11 (A4)</option>
                <option value="INDIA">INDIA — Patent Rules (A4 + Header)</option>
              </select>
            </label>
          </div>

          <div className="ps-grid-2">
            <label className="ps-field">
              <span className="ps-label">Sheet Title</span>
              <input className="ps-input" value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label className="ps-field">
              <span className="ps-label">Applicant Name (Header)</span>
              <input className="ps-input" value={applicant} onChange={(e) => setApplicant(e.target.value)} />
            </label>
          </div>

          <label className="ps-field">
            <span className="ps-label">Figure Components (one per line, 2–6 elements)</span>
            <span className="ps-help">PCT Rule 11.11 / 37 CFR §1.84: use concise 1–2 word component labels.</span>
            <textarea
              className="ps-textarea"
              rows={5}
              value={nodeLines}
              onChange={(e) => setNodeLines(e.target.value)}
            />
          </label>

          <div>
            <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={renderTrackA}>
              {busy ? "Rendering PDF/A-1b…" : "Render Track A PDF/A-1b Figure"}
            </button>
          </div>
        </Card>

        <Card
          title={`Reference Numeral Registry (${refs.length})`}
          subtitle="Monotonic REF.#### identifiers synchronized across specification paragraphs and drawing sheets."
        >
          {refs.length === 0 ? (
            <EmptyState
              title="No reference numerals registered yet"
              description="Render your first Track A drawing on the left to assign monotonic REF.0001… numerals automatically."
            />
          ) : (
            <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Reference numeral registry">
              <table className="ps-table">
                <thead>
                  <tr>
                    <th>REF ID</th>
                    <th>Numeral</th>
                    <th>Component Label</th>
                  </tr>
                </thead>
                <tbody>
                  {refs.map((r) => (
                    <tr key={r.refId}>
                      <td className="ps-mono"><strong>{r.refId}</strong></td>
                      <td className="ps-mono">{r.numeral}</td>
                      <td>{r.label ?? r.canonicalLabel ?? r.canonical_label ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <Card
        title={`Rendered Drawing Revisions (${revisions.length})`}
        subtitle="Download verified PDF/A-1b sheets or export a Track B SVG 1.1 template for an external patent illustrator."
      >
        {handoffInfo && (
          <Callout tone="ok" title="Track B Illustrator Handoff Ready">
            Handoff ID <span className="ps-mono">{handoffInfo.handoffId}</span> generated ({handoffInfo.sheetCount} sheet template(s))
            with fixed layers and least-privilege illustrator scoping.
          </Callout>
        )}

        {revisions.length === 0 ? (
          <EmptyState
            title="No drawing revisions yet"
            description="Use the Track A builder above to generate your first preflighted vector PDF/A-1b patent drawing."
          />
        ) : (
          <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Drawing revisions">
            <table className="ps-table">
              <thead>
                <tr>
                  <th>Revision</th>
                  <th>Track / Profile</th>
                  <th>Status</th>
                  <th>Created</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {revisions.map((rev) => (
                  <tr key={rev.revisionId}>
                    <td>
                      <strong>Rev #{rev.revisionNumber}</strong>
                      <div className="ps-mono ps-small ps-muted">{rev.revisionId.slice(0, 8)}</div>
                    </td>
                    <td>
                      <div className="ps-row">
                        <Badge tone="zdr">Track {rev.track}</Badge>
                        <Badge tone="info">{rev.profile}</Badge>
                      </div>
                    </td>
                    <td>
                      <Badge tone={rev.status === "approved" || rev.status === "sealed" ? "ok" : "neutral"}>
                        {rev.status}
                      </Badge>
                    </td>
                    <td className="ps-small">{formatShortDateTime(rev.createdAt)}</td>
                    <td>
                      <div className="ps-row">
                        <a
                          href={`/api/tenancy/matters/${matterId}/drawings/${rev.revisionId}/pdf`}
                          className="ps-btn ps-btn-sm ps-btn-primary"
                          download
                        >
                          Download PDF/A-1b
                        </a>
                        <button
                          type="button"
                          className="ps-btn ps-btn-sm"
                          disabled={busy}
                          onClick={() => generateHandoff(rev.revisionId)}
                        >
                          Track B SVG Handoff
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="ps-row-between" style={{ paddingTop: "0.5rem", borderTop: "1px solid var(--rule)" }}>
          <Link href={`/matters/${matterId}/draft`} className="ps-btn">
            ← Stage 4: Draft & Review
          </Link>
          <Link href={`/matters/${matterId}/packages`} className="ps-btn ps-btn-primary">
            Continue to Stage 6: Filing Packages →
          </Link>
        </div>
      </Card>
    </div>
  );
}
