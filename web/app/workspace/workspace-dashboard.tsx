"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader, formatShortDate } from "../components/ui";
import { Pilot } from "../pilot";

type MatterSummary = {
  matterId: string;
  tenantId: string;
  title: string;
  ownerUserId: string;
  createdAt: string;
  updatedAt: string;
  isSample: boolean;
  currentStage: "compliance" | "disclosure" | "claims" | "draft" | "drawings" | "packages";
  targets: string[];
  packageStatus: string | null;
};

type ProfileSnapshot = {
  tenantKind: "personal" | "firm";
  residenceJurisdiction: string | null;
  policyAcceptances: Array<{ policy_key: string }>;
};

const stageLabels = {
  compliance: "1 · Filing declarations",
  disclosure: "2 · Invention disclosure",
  claims: "3 · Claims",
  draft: "4 · Draft review",
  drawings: "5 · Drawings",
  packages: "6 · Filing package",
} as const;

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
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (modalOpen && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [modalOpen]);
  const [newTitle, setNewTitle] = useState("");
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
      if (!mRes.ok || !pRes.ok) throw new Error("workspace_unavailable");
      const list = (await mRes.json()) as MatterSummary[];
      setMatters(Array.isArray(list) ? list : []);
      setProfile((await pRes.json()) as ProfileSnapshot);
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
      const res = await fetch(withSample ? "/api/tenancy/matters/sample" : "/api/tenancy/matters", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not create matter.");
      const matterId = data.matterId as string;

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
        lead="Start a patent draft, or resume a matter from the last unfinished step."
        actions={
          <>
            <button
              type="button"
              className="ps-btn ps-btn-primary"
              onClick={() => {
                setError(null);
                if (needsOnboarding) router.push("/onboarding");
                else setModalOpen(true);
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
          {error} <button type="button" className="ps-btn ps-btn-sm" onClick={loadDashboard}>Retry loading</button>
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
            ) : !profile ? (
              <EmptyState title="Workspace unavailable" description="Your matters could not be loaded. Retry to continue." />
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
                        onClick={() => needsOnboarding ? router.push("/onboarding") : setModalOpen(true)}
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
                              href={`/matters/${m.matterId}/${m.currentStage ?? "compliance"}`}
                              style={{ fontWeight: 700, fontSize: "1.08rem", textDecoration: "none" }}
                            >
                              {m.title}
                            </Link>
                            {m.isSample && <Badge tone="demo">Practice sample</Badge>}
                          </div>
                          <p className="ps-muted ps-small">
                            Created {formatShortDate(m.createdAt)} · Updated {formatShortDate(m.updatedAt)}
                          </p>
                        </div>
                        <div className="ps-row">
                          <Badge tone={m.currentStage === "compliance" ? "warn" : "info"}>{stageLabels[m.currentStage] ?? stageLabels.compliance}</Badge>
                          {m.targets?.length > 0 && <span className="ps-small ps-muted">{m.targets.join(" · ")}</span>}
                          {m.packageStatus && <Badge>{m.packageStatus.replaceAll("_", " ")}</Badge>}
                          <Link
                            href={`/matters/${m.matterId}/${m.currentStage ?? "compliance"}`}
                            className="ps-btn ps-btn-sm ps-btn-primary"
                          >
                            Resume matter →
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
        <dialog
          ref={dialog}
          className="ps-modal ps-native-dialog"
          aria-labelledby="new-matter-title"
          onCancel={(e) => { e.preventDefault(); if (!creating) setModalOpen(false); }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.target instanceof HTMLInputElement && !creating && newTitle.trim()) {
              e.preventDefault();
              void createMatter(newTitle, false);
            }
          }}
        >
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
              {error && <Callout tone="error" role="alert">{error}</Callout>}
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
                  onClick={() => createMatter(newTitle, false)}
                >
                  {creating ? "Creating…" : "Create & Open Stage 1 →"}
                </button>
              </div>
            </div>
        </dialog>
      )}
    </div>
  );
}
