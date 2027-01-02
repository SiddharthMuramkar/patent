"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader } from "../../../components/ui";

export function ProfilesStage({ matterId }: { matterId: string }) {
  const [gate, setGate] = useState<Record<string, unknown> | null>(null);
  const [packages, setPackages] = useState<Array<Record<string, unknown>>>([]);
  const [pctRo, setPctRo] = useState("RO/US");
  const [pctIsa, setPctIsa] = useState("ISA/US");
  const [nationalOffice, setNationalOffice] = useState<"CN" | "JP" | "KR">("EP" as unknown as "CN");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "info"; text: string } | null>(null);

  const loadAll = useCallback(async () => {
    const [gRes, pRes] = await Promise.all([
      fetch(`/api/tenancy/matters/${matterId}/profiles`),
      fetch(`/api/tenancy/matters/${matterId}/profiles/packages`),
    ]);
    if (gRes.ok) setGate((await gRes.json()) as Record<string, unknown>);
    if (pRes.ok) {
      const d = await pRes.json();
      setPackages(Array.isArray(d) ? d : Array.isArray(d.packages) ? d.packages : []);
    }
  }, [matterId]);

  useEffect(() => {
    setNationalOffice("CN");
    void loadAll();
  }, [loadAll]);

  async function runPctPlan() {
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/tenancy/matters/${matterId}/profiles/pct`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        receivingOffice: pctRo,
        isa: pctIsa,
        applicantResidence: "US",
        applicantNationality: "US",
        filingLanguage: "en",
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || "Could not evaluate PCT Chapter I profile." });
      return;
    }
    setNotice({ tone: "ok", text: `Saved PCT Chapter I profile (${pctRo} / ${pctIsa}).` });
    await loadAll();
  }

  async function runEpoCheck() {
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/tenancy/matters/${matterId}/profiles/epo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ checkRule43: true, checkArt123_2: true }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || "Could not run EPO Rule 43 / Art. 123(2) check." });
      return;
    }
    setNotice({ tone: "ok", text: "EPO Rule 43 & Art. 123(2) structural check recorded." });
    await loadAll();
  }

  async function createNationalHandoff() {
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/tenancy/matters/${matterId}/profiles/national/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        office: nationalOffice,
        notes: `${nationalOffice} national-phase translation & local-agent handoff bundle`,
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || `Could not create ${nationalOffice} handoff.` });
      return;
    }
    setNotice({ tone: "ok", text: `Created ${nationalOffice} national-phase handoff bundle for local associate counsel.` });
    await loadAll();
  }

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="International Prosecution Profiles · PCT, EPO, CN / JP / KR"
        title={
          <>
            PCT, EPO <em>& Asian national phase.</em>
          </>
        }
        lead="Configure PCT Chapter I RO/ISA options, run EPO Rule 43 two-part claim & Art. 123(2) added-matter checks, prepare CN/JP/KR local-agent handoffs, and download profile DOCX bundles."
      />

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      {gate && (
        <Card title="International Profile Gate Summary">
          <div className="ps-row">
            <Badge tone="zdr">Profiles Ready</Badge>
            <span className="ps-small ps-muted">
              Country-specific profiles remain gated behind verification packs and human counsel sign-off.
            </span>
          </div>
        </Card>
      )}

      <div className="ps-grid-3">
        <Card title="PCT Chapter I (RO / ISA)" subtitle="Validate Receiving Office & International Searching Authority rules.">
          <label className="ps-field">
            <span className="ps-label">Receiving Office</span>
            <select className="ps-select" value={pctRo} onChange={(e) => setPctRo(e.target.value)}>
              <option value="RO/US">RO/US (USPTO)</option>
              <option value="RO/IN">RO/IN (IP India)</option>
              <option value="RO/IB">RO/IB (WIPO IB)</option>
              <option value="RO/EP">RO/EP (EPO)</option>
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">International Searching Authority</span>
            <select className="ps-select" value={pctIsa} onChange={(e) => setPctIsa(e.target.value)}>
              <option value="ISA/US">ISA/US</option>
              <option value="ISA/EP">ISA/EP</option>
              <option value="ISA/IN">ISA/IN</option>
              <option value="ISA/KR">ISA/KR</option>
            </select>
          </label>
          <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={runPctPlan}>
            Evaluate PCT Profile
          </button>
        </Card>

        <Card title="EPO Structural Linter" subtitle="Rule 43 two-part claim structure, 15-claim fee threshold & Art. 123(2) check.">
          <p className="ps-small ps-muted">
            Checks reference signs in parentheses, claim count beyond 15 (EPO excess claim fees), and added-matter risk
            against your frozen specification baseline.
          </p>
          <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={runEpoCheck}>
            Run EPO Rule 43 / Art. 123(2) Check
          </button>
        </Card>

        <Card title="CN / JP / KR National Phase Handoff" subtitle="Prepare local-agent translation handoff packets (never auto-filed).">
          <label className="ps-field">
            <span className="ps-label">Target National Office</span>
            <select
              className="ps-select"
              value={nationalOffice}
              onChange={(e) => setNationalOffice(e.target.value as "CN" | "JP" | "KR")}
            >
              <option value="CN">CN — CNIPA (China)</option>
              <option value="JP">JP — JPO (Japan)</option>
              <option value="KR">KR — KIPO (South Korea)</option>
            </select>
          </label>
          <button type="button" className="ps-btn" disabled={busy} onClick={createNationalHandoff}>
            Create National-Phase Handoff
          </button>
        </Card>
      </div>

      <Card title={`International Profile Packages (${packages.length})`}>
        {packages.length === 0 ? (
          <EmptyState
            title="No international profile packages rendered yet"
            description="Configure PCT, EPO, or CN/JP/KR profiles above to generate profile-specific DOCX review bundles."
          />
        ) : (
          <div className="ps-stack-sm">
            {packages.map((pkg, idx) => {
              const id = String(pkg.packageId ?? pkg.package_id ?? idx);
              return (
                <div key={id} className="ps-card ps-card-tint" style={{ padding: "0.9rem" }}>
                  <div className="ps-row-between">
                    <div>
                      <strong>{String(pkg.profile ?? pkg.jurisdiction ?? "Profile")} Package</strong>{" "}
                      <span className="ps-chip">{id.slice(0, 8)}</span>
                    </div>
                    <a
                      href={`/api/tenancy/matters/${matterId}/profiles/packages/${id}/download`}
                      className="ps-btn ps-btn-sm ps-btn-primary"
                      download
                    >
                      ↓ Download Profile DOCX
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
