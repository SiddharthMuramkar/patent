"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader, formatShortDateTime } from "../../../components/ui";

type ClaimElement = {
  id: string;
  text: string;
  start: number;
  end: number;
  kgNodeIds: string[];
};

type ClaimItem = {
  id: string;
  number: number;
  type: "system" | "method" | "crm";
  text: string;
  isIndependent: boolean;
  parentIds: string[];
  elements: ClaimElement[];
  source: "generated" | "supplied";
  multipleDependent: boolean;
};

type ClaimTree = {
  schemaVersion: "claim-tree-v1";
  claims: ClaimItem[];
};

type ClaimRevision = {
  revisionId: string;
  revisionNumber: number;
  status: string;
  isFrozen: boolean;
  contentHash: string;
  claimTree: ClaimTree;
  frozenAt?: string | null;
  createdAt?: string | null;
};

type KgNodeSummary = {
  id: string;
  type: string;
  label: string;
  provenance: string;
};

export function ClaimsStage({ matterId }: { matterId: string }) {
  const [revision, setRevision] = useState<ClaimRevision | null>(null);
  const [draftTree, setDraftTree] = useState<ClaimTree | null>(null);
  const [kgNodes, setKgNodes] = useState<KgNodeSummary[]>([]);
  const [suppliedText, setSuppliedText] = useState("");
  const [suppliedType, setSuppliedType] = useState<"system" | "method" | "crm">("system");
  const [confirmFreeze, setConfirmFreeze] = useState(false);
  const [freezeFindings, setFreezeFindings] = useState<Array<{ code?: string; message?: string; severity?: string }>>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "warn" | "info"; text: string } | null>(null);

  const loadAll = useCallback(async () => {
    const [revRes, dRes] = await Promise.all([
      fetch(`/api/tenancy/matters/${matterId}/claims?view=revisions`),
      fetch(`/api/tenancy/matters/${matterId}/disclosure`),
    ]);
    if (revRes.ok) {
      const list = (await revRes.json()) as Array<{ revisionId: string }> | null;
      if (Array.isArray(list) && list.length > 0) {
        const latestRes = await fetch(`/api/tenancy/matters/${matterId}/claims`);
        if (latestRes.ok) {
          const cData = (await latestRes.json()) as ClaimRevision | null;
          if (cData && cData.claimTree) {
            setRevision(cData);
            setDraftTree(structuredClone(cData.claimTree));
            setDirty(false);
          }
        }
      }
    }
    if (dRes.ok) {
      const dData = await dRes.json();
      const nodes = (dData?.document?.nodes ?? []) as KgNodeSummary[];
      setKgNodes(nodes.filter((n) => n.provenance !== "MODEL_HYPOTHESIS"));
    }
  }, [matterId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function generateClaims() {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/claims`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "generate",
          persist: true,
          feeAcknowledgment: { acknowledged: true },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not generate claims (extract your Stage 2 KG first).");
      await loadAll();
      setNotice({
        tone: "ok",
        text: "Generated fee-aware claim tree grounded to your Disclosure KG! Review the element links below and freeze when ready.",
      });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Claim generation failed." });
    } finally {
      setBusy(false);
    }
  }

  async function importSuppliedClaims() {
    const lines = suppliedText
      .split(/\n{2,}/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      setNotice({ tone: "error", text: "Paste one or more verbatim claims separated by blank lines." });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/claims`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "import_supplied",
          persist: true,
          claims: lines.map((text, idx) => ({
            text,
            type: idx === 0 ? suppliedType : undefined,
          })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not import supplied claims.");
      if (data.claimTree) {
        setDraftTree(structuredClone(data.claimTree as ClaimTree));
      }
      setSuppliedText("");
      await loadAll();
      setNotice({
        tone: "ok",
        text: "Verbatim supplied claims imported! Tag any unlinked claim elements to KG nodes below before freezing.",
      });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Import failed." });
    } finally {
      setBusy(false);
    }
  }

  function toggleElementNode(claimId: string, elementId: string, nodeId: string) {
    if (!draftTree) return;
    const next = structuredClone(draftTree);
    const claim = next.claims.find((c) => c.id === claimId);
    const el = claim?.elements.find((e) => e.id === elementId);
    if (!el) return;
    if (el.kgNodeIds.includes(nodeId)) {
      if (el.kgNodeIds.length > 1) {
        el.kgNodeIds = el.kgNodeIds.filter((id) => id !== nodeId);
      }
    } else {
      el.kgNodeIds = [...el.kgNodeIds, nodeId];
    }
    setDraftTree(next);
    setDirty(true);
  }

  async function saveDraftTree() {
    if (!draftTree) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/claims`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "create_draft", claimTree: draftTree }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save claim draft.");
      await loadAll();
      setNotice({ tone: "ok", text: "Saved updated KG-node grounding links to a new draft claim revision." });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Save failed." });
    } finally {
      setBusy(false);
    }
  }

  async function freezeClaims() {
    if (!draftTree) return;
    if (!confirmFreeze) {
      setNotice({ tone: "error", text: "Check the human confirmation box before freezing claims." });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/claims`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "freeze",
          claimTree: draftTree,
          confirmHumanFreeze: true,
          ...(revision?.isFrozen ? { parentRevisionId: revision.revisionId } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const list = Array.isArray(data.findings) ? data.findings : [];
        setFreezeFindings(list);
        throw new Error(
          list.length > 0
            ? `Claim Freeze blocked: ${list.map((f: { message?: string; code?: string }) => f.message || f.code).join("; ")}`
            : data.error || "Claim freeze blocked.",
        );
      }
      setFreezeFindings([]);
      await loadAll();
      setConfirmFreeze(false);
      setNotice({
        tone: "ok",
        text: `Claim revision frozen permanently! SHA-256 ${String(data.contentHash ?? "").slice(0, 16)}…. Proceed to Stage 4 to draft the specification.`,
      });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Claim freeze failed." });
    } finally {
      setBusy(false);
    }
  }

  const claims = draftTree?.claims ?? [];
  const totalClaims = claims.length;
  const indepClaims = claims.filter((c) => c.isIndependent).length;
  const overIn = totalClaims > 10;
  const overUs = totalClaims > 20 || indepClaims > 3;

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Stage 3 of 6 · Fee-Aware Claim Tree & Freeze Gate"
        title={
          <>
            Ground claims <em>& freeze before drafting.</em>
          </>
        }
        lead="Generate fee-aware claims from your Disclosure KG or paste verbatim supplied claims. Every claim element must link to at least one eligible KG node before human Claim Freeze."
        actions={
          <Link href={`/matters/${matterId}/draft`} className="ps-btn ps-btn-primary">
            Continue to Stage 4: Draft & Review →
          </Link>
        }
      />

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      <div className="ps-grid-3">
        <div className="ps-stat">
          <span className="ps-stat-label">Freeze Status</span>
          <div className="ps-row" style={{ marginTop: "0.25rem" }}>
            {revision?.isFrozen ? (
              <Badge tone="ok">Frozen · Rev #{revision.revisionNumber}</Badge>
            ) : revision ? (
              <Badge tone="warn">Draft · Needs Human Freeze</Badge>
            ) : (
              <Badge tone="neutral">No Claims Yet</Badge>
            )}
          </div>
          {revision?.contentHash && (
            <span className="ps-mono ps-small ps-muted">SHA-256: {revision.contentHash.slice(0, 14)}…</span>
          )}
        </div>

        <div className="ps-stat">
          <span className="ps-stat-label">India Claim Budget (10 Included)</span>
          <span className="ps-stat-value">{totalClaims} / 10</span>
          <Badge tone={overIn ? "warn" : "ok"}>{overIn ? "Excess IN Claim Fees Apply" : "Within Base IN Fee"}</Badge>
        </div>

        <div className="ps-stat">
          <span className="ps-stat-label">US Claim Budget (3 Indep / 20 Total)</span>
          <span className="ps-stat-value">
            {indepClaims}/3 · {totalClaims}/20
          </span>
          <Badge tone={overUs ? "warn" : "ok"}>{overUs ? "Excess US Claim Fees Apply" : "Within Base US Fee"}</Badge>
        </div>
      </div>

      <div className="ps-grid-2">
        <Card
          title="Path A — Generate Fee-Aware Claims from KG"
          subtitle="Synthesizes independent & dependent claims anchored directly to your approved Stage 2 KG nodes."
          tint
        >
          <p className="ps-small ps-muted">
            Eligible KG nodes available for grounding: <strong>{kgNodes.length}</strong>.
          </p>
          <div>
            <button
              type="button"
              className="ps-btn ps-btn-primary"
              disabled={busy || kgNodes.length === 0}
              onClick={generateClaims}
            >
              {busy ? "Generating…" : "Generate Grounded Claim Tree"}
            </button>
          </div>
          {kgNodes.length === 0 && (
            <p className="ps-small ps-muted">
              No eligible KG nodes found yet.{" "}
              <Link href={`/matters/${matterId}/disclosure`}>Complete Stage 2 Disclosure extraction first →</Link>
            </p>
          )}
        </Card>

        <Card
          title="Path B — Paste Verbatim Supplied Claims"
          subtitle="Your supplied claim wording stays 100% verbatim; separate claims with a blank line."
        >
          <div className="ps-row">
            <label className="ps-field" style={{ flex: "1 1 10rem" }}>
              <span className="ps-label">Independent Claim Type</span>
              <select
                className="ps-select"
                value={suppliedType}
                onChange={(e) => setSuppliedType(e.target.value as "system" | "method" | "crm")}
              >
                <option value="system">System / Apparatus</option>
                <option value="method">Method</option>
                <option value="crm">Computer-Readable Medium (CRM)</option>
              </select>
            </label>
          </div>
          <label className="ps-field">
            <span className="ps-label">Verbatim Claim Text</span>
            <textarea
              className="ps-textarea"
              rows={4}
              placeholder={"1. A tabletop lunar regolith sorter comprising: a vibrating ramp; a dual-band optical sensor; and a pneumatic diverter valve.\n\n2. The sorter of claim 1, further comprising a resilient felt stop along a lower tray edge."}
              value={suppliedText}
              onChange={(e) => setSuppliedText(e.target.value)}
            />
          </label>
          <div>
            <button
              type="button"
              className="ps-btn"
              disabled={busy || suppliedText.trim().length === 0 || kgNodes.length === 0}
              onClick={importSuppliedClaims}
            >
              Import Verbatim Claims
            </button>
          </div>
        </Card>
      </div>

      <Card
        title={`Claim Tree & KG Element Grounding (${claims.length} claims)`}
        subtitle="Click any KG node chip on a claim element to link or unlink evidence. Every element needs at least one eligible KG node."
        action={
          dirty && (
            <button type="button" className="ps-btn ps-btn-sm ps-btn-primary" disabled={busy} onClick={saveDraftTree}>
              Save Grounding Changes
            </button>
          )
        }
      >
        {claims.length === 0 ? (
          <EmptyState
            title="No claim tree created yet"
            description="Click 'Generate Grounded Claim Tree' above or paste your own verbatim supplied claims to build your claim hierarchy."
          />
        ) : (
          <div className="ps-stack">
            {claims.map((claim) => (
              <article
                key={claim.id}
                className="ps-card ps-card-tint"
                style={{
                  marginLeft: claim.isIndependent ? 0 : "1.25rem",
                  borderLeftWidth: claim.isIndependent ? "4px" : "2px",
                  borderLeftColor: claim.isIndependent ? "var(--accent)" : "var(--brass-line)",
                }}
              >
                <div className="ps-card-body">
                  <div className="ps-row-between">
                    <div className="ps-row">
                      <span className="ps-chip">{claim.id}</span>
                      <Badge tone={claim.isIndependent ? "zdr" : "neutral"}>
                        {claim.isIndependent ? "Independent" : `Depends on ${claim.parentIds.join(", ")}`}
                      </Badge>
                      <Badge tone="info">{claim.type}</Badge>
                      <Badge tone="neutral">{claim.source}</Badge>
                    </div>
                  </div>
                  <p style={{ fontFamily: "var(--display)", fontSize: "1.06rem", lineHeight: 1.55 }}>{claim.text}</p>

                  <div className="ps-stack-sm">
                    {claim.elements.map((el) => (
                      <div key={el.id} className="ps-card" style={{ padding: "0.75rem" }}>
                        <div className="ps-row-between" style={{ marginBottom: "0.35rem" }}>
                          <span className="ps-mono ps-small">
                            <strong>{el.id}</strong> — “{el.text}”
                          </span>
                          <Badge tone={el.kgNodeIds.length > 0 ? "ok" : "error"}>
                            {el.kgNodeIds.length} KG link(s)
                          </Badge>
                        </div>
                        <div className="ps-row">
                          {kgNodes.slice(0, 10).map((node) => {
                            const linked = el.kgNodeIds.includes(node.id);
                            return (
                              <button
                                key={node.id}
                                type="button"
                                className={linked ? "ps-chip ps-chip-active" : "ps-chip"}
                                style={{ minBlockSize: "2rem", cursor: "pointer" }}
                                title={`${node.type}: ${node.label}`}
                                onClick={() => toggleElementNode(claim.id, el.id, node.id)}
                              >
                                {linked ? "✓ " : "+ "}
                                {node.id} ({node.label.slice(0, 22)})
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </Card>

      {claims.length > 0 && (
        <Card
          title="Human Claim Freeze Gate"
          subtitle="Seals an immutable, SHA-256 content-hashed Claim Revision in Postgres before Stage 4 specification drafting."
          tint
        >
          {revision?.isFrozen && !dirty ? (
            <Callout tone="ok" title={`Claims Frozen · Revision #${revision.revisionNumber}`}>
              Sealed on {formatShortDateTime(revision.frozenAt ?? revision.createdAt)} · Hash{" "}
              <span className="ps-mono">{revision.contentHash}</span>. Editing claims later creates a new draft revision
              and automatically flags only affected specification slots for re-drafting.
            </Callout>
          ) : (
            <div className="ps-stack-sm">
              {freezeFindings.length > 0 && (
                <Callout tone="error" title="Claim Freeze Gate Findings" role="alert">
                  <ul style={{ margin: "0.3rem 0 0", paddingLeft: "1.2rem" }}>
                    {freezeFindings.map((f, idx) => (
                      <li key={`${f.code ?? idx}`}>
                        <strong>{f.code ?? "BLOCK"}</strong>: {f.message}
                      </li>
                    ))}
                  </ul>
                </Callout>
              )}
              <label className="ps-check">
                <input
                  type="checkbox"
                  checked={confirmFreeze}
                  onChange={(e) => setConfirmFreeze(e.target.checked)}
                />
                <span>
                  I confirm that I have reviewed every claim element and KG evidence link, and I authorize freezing this
                  claim revision for specification drafting.
                </span>
              </label>
              <div className="ps-row-between">
                <Link href={`/matters/${matterId}/disclosure`} className="ps-btn">
                  ← Stage 2: Disclosure
                </Link>
                <button
                  type="button"
                  className="ps-btn ps-btn-primary"
                  disabled={busy || !confirmFreeze}
                  onClick={freezeClaims}
                >
                  {busy ? "Sealing Claim Freeze…" : "Freeze Claims Permanently"}
                </button>
              </div>
            </div>
          )}

          {revision?.isFrozen && (
            <div className="ps-row-between">
              <Link href={`/matters/${matterId}/disclosure`} className="ps-btn">
                ← Stage 2: Disclosure
              </Link>
              <Link href={`/matters/${matterId}/draft`} className="ps-btn ps-btn-primary">
                Proceed to Stage 4: Specification Draft & 5-Axis Review →
              </Link>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
