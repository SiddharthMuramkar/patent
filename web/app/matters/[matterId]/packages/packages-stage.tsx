"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader, formatShortDateTime } from "../../../components/ui";

type PackageArtifact = {
  artifactId: string;
  name: string;
  artifactKind: string;
  mimeType: string;
  contentSha256: string;
  byteSize: number;
  downloadUrl: string;
};

type FilingPackage = {
  packageId: string;
  jurisdiction: "US" | "IN";
  filingKind: "US_UTILITY" | "US_PROVISIONAL" | "IN_COMPLETE" | "IN_PROVISIONAL";
  status: string;
  createdAt: string;
  manifestSha256: string;
  feeScheduleVersion: string;
  humanAttestedBy: string | null;
  humanAttestedAt: string | null;
  manifest?: {
    fees?: { currency?: string; total?: number; worstCaseTotal?: number; lineItems?: Array<{ label: string; amount: number }> };
  };
  deadlineSchedule?: { items?: Array<{ code?: string; label?: string; dueIn?: string; citation?: string }> };
  artifacts: PackageArtifact[];
};

const FILING_KINDS = [
  { id: "US_UTILITY", label: "US Non-Provisional Utility (35 U.S.C. §111(a))", jur: "US" },
  { id: "US_PROVISIONAL", label: "US Provisional Application (35 U.S.C. §111(b))", jur: "US" },
  { id: "IN_COMPLETE", label: "India Complete Specification (Form 2)", jur: "IN" },
  { id: "IN_PROVISIONAL", label: "India Provisional Specification (Form 2)", jur: "IN" },
] as const;

export function PackagesStage({ matterId }: { matterId: string }) {
  const [packages, setPackages] = useState<FilingPackage[]>([]);
  const [filingKind, setFilingKind] = useState<string>("US_UTILITY");
  const [filerName, setFilerName] = useState("");
  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "warn" | "info"; text: string } | null>(null);

  const loadPackages = useCallback(async () => {
    const res = await fetch(`/api/tenancy/matters/${matterId}/packages`);
    if (res.ok) {
      const data = await res.json();
      setPackages(Array.isArray(data.packages) ? data.packages : []);
    }
  }, [matterId]);

  useEffect(() => {
    void loadPackages();
  }, [loadPackages]);

  async function buildPackage() {
    setBusy(true);
    setNotice({ tone: "info", text: `Dispatching ${filingKind} filing package assembly to the Python worker…` });
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/packages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filingKind }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not enqueue package generation.");
      const commandId = data.commandId as string;
      setPolling(true);

      let done = false;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const wRes = await fetch(`/api/tenancy/matters/${matterId}/workflows`);
        if (!wRes.ok) continue;
        const wData = await wRes.json();
        const cmd = (wData.commands ?? []).find((c: { commandId: string }) => c.commandId === commandId);
        if (cmd?.status === "completed") {
          done = true;
          break;
        }
        if (cmd?.status === "failed") {
          throw new Error(cmd.lastError || "Package generation failed in worker.");
        }
      }
      await loadPackages();
      setNotice(
        done
          ? { tone: "ok", text: `Generated ${filingKind} package with dual-DOCX artifacts and immutable manifest!` }
          : { tone: "warn", text: "Package workflow is still queued — confirm the Python worker is running." },
      );
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Package build failed." });
    } finally {
      setPolling(false);
      setBusy(false);
    }
  }

  async function transitionPackage(packageId: string, toStatus: string) {
    if (toStatus === "filed" && !filerName.trim()) {
      setNotice({ tone: "error", text: "Enter the named human filer's full name to attest manual office filing." });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/filing-packages/${packageId}/transition`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          status: toStatus,
          reason: `Human lifecycle transition to ${toStatus}`,
          ...(toStatus === "filed"
            ? { humanAttestedBy: filerName.trim(), confirmHumanSignature: true }
            : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Lifecycle transition rejected.");
      await loadPackages();
      setNotice({ tone: "ok", text: `Package transitioned to '${toStatus}'.` });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Transition failed." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Stage 6 of 6 · Dual-DOCX Filing Packages & Human Sign-Off"
        title={
          <>
            Filing packages <em>& human filing boundary.</em>
          </>
        }
        lead="Assemble review redline DOCX, filing clean DOCX, manifest SHA-256 checksums, worst-case vs verified fee sheets, and starter deadline schedules. A named human must personally sign and file every submission."
        actions={
          <Link href={`/matters/${matterId}/ids`} className="ps-btn">
            IDS & Form 3 Ledger →
          </Link>
        }
      />

      <Callout tone="warn" title="Hard Signature & Filing Boundary (Zero Auto-Sign / Zero Auto-File)">
        Patent Studio NEVER inserts <code>/Name/</code> S-signatures, Digital Signature Certificates (DSC), e-Signatures,
        or submits applications directly to USPTO Patent Center or IP India. Download your review and clean DOCX artifacts
        for personal practitioner review and manual filing.
      </Callout>

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      <Card
        title="Build a New Filing Package"
        subtitle="Uses your latest frozen Claim Revision, Specification Draft, and Compliance Gate snapshot."
        tint
      >
        <div className="ps-row">
          <label className="ps-field" style={{ flex: "1 1 20rem" }}>
            <span className="ps-label">Jurisdiction & Filing Kind</span>
            <select className="ps-select" value={filingKind} onChange={(e) => setFilingKind(e.target.value)}>
              {FILING_KINDS.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="ps-btn ps-btn-primary"
            style={{ alignSelf: "end" }}
            disabled={busy}
            onClick={buildPackage}
          >
            {polling ? "Worker Building Package…" : "Generate Filing Package (Worker)"}
          </button>
        </div>
      </Card>

      {packages.length === 0 ? (
        <Card title="Generated Filing Packages">
          <EmptyState
            title="No filing packages generated yet"
            description="Complete Stages 1–4 (Compliance cleared, KG extracted, Claims frozen, Specification drafted), then click 'Generate Filing Package (Worker)' above."
          />
        </Card>
      ) : (
        <div className="ps-stack">
          {packages.map((pkg) => (
            <Card
              key={pkg.packageId}
              title={`${pkg.filingKind} · ${pkg.jurisdiction}`}
              subtitle={`Package ${pkg.packageId.slice(0, 8)} · Created ${formatShortDateTime(pkg.createdAt)} · Manifest SHA-256 ${pkg.manifestSha256.slice(0, 14)}…`}
              action={
                <Badge tone={pkg.status === "filed" ? "ok" : pkg.status === "blocked" ? "error" : "info"}>
                  {pkg.status}
                </Badge>
              }
            >
              <div className="ps-stack-sm">
                <strong className="ps-small">Downloadable Artifacts ({pkg.artifacts.length})</strong>
                <div className="ps-row">
                  {pkg.artifacts.map((art) => (
                    <a
                      key={art.artifactId}
                      href={art.downloadUrl}
                      className={art.name.endsWith(".docx") ? "ps-btn ps-btn-sm ps-btn-primary" : "ps-btn ps-btn-sm"}
                      download
                    >
                      ↓ {art.name} ({Math.max(1, Math.round(art.byteSize / 1024))} KB)
                    </a>
                  ))}
                </div>
                {!pkg.artifacts.some((a) => a.name.includes("clean")) && (
                  <p className="ps-small ps-muted">
                    Safety Gate: <code>filing_clean.docx</code> is withheld until open Stage 4 verification blockers are
                    resolved or waived. Review the redlined <code>.docx</code> artifact first.
                  </p>
                )}
              </div>

              <div className="ps-row-between" style={{ paddingTop: "0.75rem", borderTop: "1px solid var(--rule)" }}>
                <div className="ps-row">
                  {pkg.status === "blocked" && (
                    <button
                      type="button"
                      className="ps-btn ps-btn-sm"
                      disabled={busy}
                      onClick={() => transitionPackage(pkg.packageId, "draft")}
                    >
                      Move to Draft
                    </button>
                  )}
                  {pkg.status === "draft" && (
                    <button
                      type="button"
                      className="ps-btn ps-btn-sm ps-btn-primary"
                      disabled={busy}
                      onClick={() => transitionPackage(pkg.packageId, "ready_for_human_signature")}
                    >
                      Mark Ready for Human Signature →
                    </button>
                  )}
                  {pkg.status === "ready_for_human_signature" && (
                    <button
                      type="button"
                      className="ps-btn ps-btn-sm ps-btn-primary"
                      disabled={busy}
                      onClick={() => transitionPackage(pkg.packageId, "ready_for_human_filing")}
                    >
                      Mark Ready for Human Filing →
                    </button>
                  )}
                  {pkg.status === "ready_for_human_filing" && (
                    <div className="ps-row">
                      <input
                        className="ps-input"
                        style={{ minBlockSize: "2.25rem", width: "16rem" }}
                        placeholder="Named human filer full name"
                        aria-label="Named human filer full name"
                        value={filerName}
                        onChange={(e) => setFilerName(e.target.value)}
                      />
                      <button
                        type="button"
                        className="ps-btn ps-btn-sm ps-btn-primary"
                        disabled={busy}
                        onClick={() => transitionPackage(pkg.packageId, "filed")}
                      >
                        Attest Filed Manually ✓
                      </button>
                    </div>
                  )}
                  {pkg.humanAttestedBy && (
                    <Badge tone="ok">
                      Filed by {pkg.humanAttestedBy} ({formatShortDateTime(pkg.humanAttestedAt)})
                    </Badge>
                  )}
                </div>
                <span className="ps-mono ps-small ps-muted">Fees: {pkg.feeScheduleVersion}</span>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
