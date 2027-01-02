"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader, formatShortDate } from "../components/ui";
import { Pilot } from "../pilot";

type MatterSummary = {
  matterId: string;
  tenantId: string;
  title: string;
  ownerUserId: string;
  createdAt: string;
  updatedAt: string;
};

type ProfileSnapshot = {
  tenantKind: "personal" | "firm";
  residenceJurisdiction: string | null;
  policyAcceptances: Array<{ policy_key: string }>;
};

const SAMPLE_DISCLOSURE = [
  "Invention Title: Tabletop Lunar Regolith Optical Sorter",
  "Architecture: A striped inclined vibrating ramp feeds regolith particles onto a matte sorting tray bounded by a resilient felt stop along the lower tray edge.",
  "Sensing & Actuation: A dual-band optical sensor mounted 40 mm above the tray measures reflectance contrast between ilmenite particles above 200 microns and basaltic fines, outputs an observable telemetry trace over a bus interface, and triggers a low-pressure pneumatic diverter valve within 12 ms.",
  "Control Loop: A closed-loop microcontroller adjusts ramp vibration frequency between 35 Hz and 55 Hz based on hopper flow rate so particles form a monolayer prior to optical inspection.",
].join("\n\n");

export function WorkspaceDashboard({
  projectId,
  initialJobId,
  liveRequestKiB,
  defaultTab,
  showReferences,
}: {
  projectId: string;
  initialJobId?: string;
  liveRequestKiB?: number;
  defaultTab: "matters" | "sandbox";
  showReferences: boolean;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<"matters" | "sandbox">(defaultTab);
  const [matters, setMatters] = useState<MatterSummary[]>([]);
  const [profile, setProfile] = useState<ProfileSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [modalOpen, setModalOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [attachSample, setAttachSample] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [mRes, pRes] = await Promise.all([
        fetch("/api/tenancy/matters"),
        fetch("/api/tenancy/profile"),
      ]);
      if (mRes.ok) {
        const list = (await mRes.json()) as MatterSummary[];
        setMatters(Array.isArray(list) ? list : []);
      }
      if (pRes.ok) {
        setProfile((await pRes.json()) as ProfileSnapshot);
      }
    } catch {
      setError("Could not load matters. Check your connection and refresh.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return matters;
    return matters.filter(
      (m) => m.title.toLowerCase().includes(q) || m.matterId.toLowerCase().includes(q),
    );
  }, [matters, query]);

  const needsOnboarding =
    profile !== null &&
    (!profile.residenceJurisdiction ||
      !profile.policyAcceptances.some((p) => p.policy_key === "upl_clickthrough"));

  async function createMatter(title: string, withSample: boolean) {
    const trimmed = title.trim();
    if (!trimmed) {
      setError("Enter a matter title to continue.");
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/tenancy/matters", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not create matter.");
      const matterId = data.matterId as string;

      if (withSample) {
        await fetch(`/api/tenancy/matters/${matterId}/uploads`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            filename: "sample-inventor-disclosure.txt",
            contentType: "text/plain",
            contentText: SAMPLE_DISCLOSURE,
          }),
        });
      }

      setModalOpen(false);
      setNewTitle("");
      router.push(`/matters/${matterId}/compliance`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create matter.");
      setCreating(false);
    }
  }

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker={profile?.tenantKind === "firm" ? "Mode B · Firm Workspace" : "Mode A · Personal Workspace"}
        title={
          <>
            Patent <em>matters.</em>
          </>
        }
        lead="Every matter moves through six structured stages: Pre-Intake Compliance, Disclosure Knowledge Graph, Frozen Claims, Grounded Specification, Formal Drawings, and Dual-DOCX Filing Packages."
        actions={
          <>
            <button
              type="button"
              className="ps-btn ps-btn-primary"
              onClick={() => {
                setError(null);
                setModalOpen(true);
              }}
            >
              + New Matter
            </button>
            <Link href="/onboarding" className="ps-btn">
              Guided Setup
            </Link>
          </>
        }
      />

      {needsOnboarding && (
        <Callout tone="warn" title="Complete your 2-minute compliance setup">
          Declare your residence jurisdiction and record your UPL acknowledgment so compliance gates and foreign-filing
          license prompts match your profile.{" "}
          <Link href="/onboarding" style={{ fontWeight: 700 }}>
            Open Guided Setup →
          </Link>
        </Callout>
      )}

      {error && (
        <Callout tone="error" title="Notice" role="alert">
          {error}
        </Callout>
      )}

      <div className="ps-tabs" role="tablist" aria-label="Workspace views">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "matters"}
          className="ps-tab"
          onClick={() => setTab("matters")}
        >
          Matters Dashboard ({matters.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "sandbox"}
          className="ps-tab"
          onClick={() => setTab("sandbox")}
        >
          Legacy Sandbox Drafts
        </button>
      </div>

      {tab === "matters" ? (
        <div className="ps-stack-lg">
          <div className="ps-grid-auto">
            <div className="ps-stat">
              <span className="ps-stat-label">Active Matters</span>
              <span className="ps-stat-value">{matters.length}</span>
            </div>
            <div className="ps-stat">
              <span className="ps-stat-label">Residence Jurisdiction</span>
              <span className="ps-stat-value">{profile?.residenceJurisdiction ?? "Unset"}</span>
            </div>
            <div className="ps-stat">
              <span className="ps-stat-label">Quick Tools</span>
              <div className="ps-row" style={{ marginTop: "0.25rem" }}>
                <Link href="/docket" className="ps-btn ps-btn-sm">
                  Docket & .ics
                </Link>
                <Link href="/search" className="ps-btn ps-btn-sm">
                  Search Sandbox
                </Link>
                {showReferences && (
                  <Link href="/public-references" className="ps-btn ps-btn-sm">
                    Public Refs
                  </Link>
                )}
              </div>
            </div>
          </div>

          <Card
            title="Your Matters"
            subtitle="Open any matter to continue through the 6-stage drafting studio."
            action={
              <label className="ps-row" style={{ gap: "0.4rem" }}>
                <span className="ps-sr-only">Filter matters</span>
                <input
                  type="search"
                  className="ps-input"
                  style={{ minBlockSize: "2.3rem", width: "min(18rem, 100%)" }}
                  placeholder="Filter matters…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
            }
          >
            {loading ? (
              <p className="ps-muted">Loading your matters…</p>
            ) : filtered.length === 0 ? (
              <EmptyState
                title={matters.length === 0 ? "No patent matters yet" : "No matters match your filter"}
                description={
                  matters.length === 0
                    ? "Start a fresh matter or load our synthetic Tabletop Moon Sorter sample matter to try all six drafting stages right now."
                    : "Try a shorter search term or clear your filter."
                }
                action={
                  matters.length === 0 ? (
                    <div className="ps-row">
                      {needsOnboarding ? (
                        <Link href="/onboarding" className="ps-btn ps-btn-primary">
                          Start 3-Step Guided Setup →
                        </Link>
                      ) : (
                        <button
                          type="button"
                          className="ps-btn ps-btn-primary"
                          disabled={creating}
                          onClick={() => createMatter("Tabletop Lunar Regolith Optical Sorter", true)}
                        >
                          {creating ? "Creating…" : "Launch Sample Matter (Moon Sorter) →"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="ps-btn"
                        onClick={() => setModalOpen(true)}
                      >
                        + Custom Matter
                      </button>
                    </div>
                  ) : (
                    <button type="button" className="ps-btn" onClick={() => setQuery("")}>
                      Clear Filter
                    </button>
                  )
                }
              />
            ) : (
              <div className="ps-stack-sm">
                {filtered.map((m) => (
                  <article key={m.matterId} className="ps-card ps-card-tint">
                    <div className="ps-card-body" style={{ gap: "0.75rem" }}>
                      <div className="ps-row-between">
                        <div>
                          <div className="ps-row" style={{ gap: "0.5rem" }}>
                            <Link
                              href={`/matters/${m.matterId}/compliance`}
                              style={{ fontWeight: 700, fontSize: "1.08rem", textDecoration: "none" }}
                            >
                              {m.title}
                            </Link>
                            <span className="ps-chip">{m.matterId.slice(0, 8)}</span>
                          </div>
                          <p className="ps-muted ps-small">
                            Created {formatShortDate(m.createdAt)} · Updated {formatShortDate(m.updatedAt)}
                          </p>
                        </div>
                        <div className="ps-row">
                          <Badge tone="zdr">6-Stage Studio</Badge>
                          <Link
                            href={`/matters/${m.matterId}/compliance`}
                            className="ps-btn ps-btn-sm ps-btn-primary"
                          >
                            Open Studio →
                          </Link>
                        </div>
                      </div>

                      <div className="ps-row">
                        <Link href={`/matters/${m.matterId}/compliance`} className="ps-btn ps-btn-sm">
                          1. Compliance
                        </Link>
                        <Link href={`/matters/${m.matterId}/disclosure`} className="ps-btn ps-btn-sm">
                          2. Disclosure & KG
                        </Link>
                        <Link href={`/matters/${m.matterId}/claims`} className="ps-btn ps-btn-sm">
                          3. Claims
                        </Link>
                        <Link href={`/matters/${m.matterId}/draft`} className="ps-btn ps-btn-sm">
                          4. Draft & Review
                        </Link>
                        <Link href={`/matters/${m.matterId}/drawings`} className="ps-btn ps-btn-sm">
                          5. Drawings
                        </Link>
                        <Link href={`/matters/${m.matterId}/packages`} className="ps-btn ps-btn-sm">
                          6. Packages
                        </Link>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </Card>
        </div>
      ) : (
        <Card
          title="Legacy Pilot Sandbox"
          subtitle="Original single-shot synthetic JSON intake preserved for backwards compatibility and legacy tracking links."
        >
          <Pilot projectId={projectId} initialJobId={initialJobId} liveRequestKiB={liveRequestKiB} />
        </Card>
      )}

      {modalOpen && (
        <div
          className="ps-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="new-matter-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !creating) setModalOpen(false);
          }}
        >
          <div className="ps-modal">
            <div className="ps-card-header">
              <h2 id="new-matter-title" className="ps-h3">
                Create a new patent matter
              </h2>
              <button
                type="button"
                className="ps-btn ps-btn-sm"
                disabled={creating}
                onClick={() => setModalOpen(false)}
              >
                Close
              </button>
            </div>
            <div className="ps-card-body">
              <label className="ps-field">
                <span className="ps-label">Working matter title</span>
                <input
                  type="text"
                  className="ps-input"
                  placeholder="e.g., Optical Regolith Separator with Closed-Loop Feed"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  maxLength={200}
                  autoFocus
                />
              </label>
              <label className="ps-check">
                <input
                  type="checkbox"
                  checked={attachSample}
                  onChange={(e) => setAttachSample(e.target.checked)}
                />
                <span className="ps-small">
                  Pre-load a synthetic sample disclosure note so you can test KG extraction immediately in Stage 2
                </span>
              </label>
              <div className="ps-row-between">
                <button
                  type="button"
                  className="ps-btn"
                  disabled={creating}
                  onClick={() => createMatter("Tabletop Lunar Regolith Optical Sorter", true)}
                >
                  Use Sample Matter Instead
                </button>
                <button
                  type="button"
                  className="ps-btn ps-btn-primary"
                  disabled={creating || newTitle.trim().length === 0}
                  onClick={() => createMatter(newTitle, attachSample)}
                >
                  {creating ? "Creating…" : "Create & Open Stage 1 →"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
