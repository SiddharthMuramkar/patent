"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader } from "../../../components/ui";

type MatterGatePayload = {
  blocked?: boolean;
  hardStop?: boolean;
  reasons?: Array<string | { code?: string; message?: string }>;
};

export function ProfilesStage({ matterId }: { matterId: string }) {
  const [gate, setGate] = useState<MatterGatePayload | null>(null);
  const [packages, setPackages] = useState<Array<Record<string, unknown>>>([]);
  const [pctRo, setPctRo] = useState<"RO/US" | "RO/IN" | "RO/IB" | "RO/EP">("RO/US");
  const [pctIsa, setPctIsa] = useState<"ISA/US" | "ISA/EP" | "ISA/IN">("ISA/US");
  const [epoRoute, setEpoRoute] = useState<"euro_direct" | "euro_pct">("euro_direct");
  const [epoLanguage, setEpoLanguage] = useState<"EN" | "FR" | "DE">("EN");
  const [nationalOffice, setNationalOffice] = useState<"CN" | "JP" | "KR">("CN");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "info"; text: string } | null>(null);

  const loadAll = useCallback(async () => {
    const [gRes, pRes] = await Promise.all([
      fetch(`/api/tenancy/matters/${matterId}/profiles`),
      fetch(`/api/tenancy/matters/${matterId}/profiles/packages`),
    ]);
    if (gRes.ok) setGate((await gRes.json()) as MatterGatePayload);
    if (pRes.ok) {
      const d = await pRes.json();
      setPackages(Array.isArray(d) ? d : Array.isArray(d.packages) ? d.packages : []);
    }
  }, [matterId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function buildCanonicalIrFromMatter(): Promise<Record<string, unknown>> {
    const draftRes = await fetch(`/api/tenancy/matters/${matterId}/draft`);
    const draft = draftRes.ok ? ((await draftRes.json()) as Record<string, unknown>) : {};
    const spec = (draft.latestSpec as { assembly?: { sections?: Array<{ heading?: string; paragraphs?: Array<{ text?: string }> }> } } | null) ?? null;
    const claimRev = (draft.latestClaimRevision as { claimTree?: { claims?: Array<{ number?: number; text?: string }> } } | null) ?? null;
    const description = (spec?.assembly?.sections ?? [])
      .flatMap((s) => (s.paragraphs ?? []).map((p) => p.text ?? ""))
      .filter(Boolean)
      .join("\n\n");
    const claims = (claimRev?.claimTree?.claims ?? []).map((c, idx) => ({
      number: c.number ?? idx + 1,
      text: c.text ?? `Claim ${idx + 1}.`,
    }));
    return {
      sourceLanguage: "en",
      title: "Patent Specification Review Draft",
      abstract: description.slice(0, 400) || "Technical disclosure prepared for human practitioner review.",
      description: description || "Detailed technical description grounded in inventor-supplied disclosure notes.",
      claims: claims.length > 0 ? claims : [{ number: 1, text: "A system comprising an optical sorting assembly." }],
    };
  }

  async function runPctPlan() {
    setBusy(true);
    setNotice(null);
    const ir = await buildCanonicalIrFromMatter();
    const res = await fetch(`/api/tenancy/matters/${matterId}/profiles/pct`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ro: pctRo,
        isa: pctIsa,
        ir,
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || data.code || "Could not evaluate PCT Chapter I profile." });
      return;
    }
    setNotice({ tone: "ok", text: `Assembled PCT Chapter I profile (${pctRo} / ${pctIsa}).` });
    await loadAll();
  }

  async function runEpoCheck() {
    setBusy(true);
    setNotice(null);
    const ir = await buildCanonicalIrFromMatter();
    const res = await fetch(`/api/tenancy/matters/${matterId}/profiles/epo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        routeKind: epoRoute,
        language: epoLanguage,
        ir,
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || data.code || "Could not run EPO Rule 43 / Art. 123(2) check." });
      return;
    }
    setNotice({ tone: "ok", text: `EPO ${epoRoute} (${epoLanguage}) Rule 43 & Art. 123(2) package recorded.` });
    await loadAll();
  }

  async function createNationalHandoff() {
    setBusy(true);
    setNotice(null);
    const ir = await buildCanonicalIrFromMatter();
    const res = await fetch(`/api/tenancy/matters/${matterId}/profiles/national/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jurisdiction: nationalOffice,
        routeKind: "pct_national_phase",
        ir,
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || data.code || `Could not create ${nationalOffice} handoff.` });
      return;
    }
    setNotice({ tone: "ok", text: `Created ${nationalOffice} national-phase handoff bundle for local associate counsel.` });
    await loadAll();
  }

  const gateReasons = Array.isArray(gate?.reasons) ? gate.reasons : [];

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
          <div className="ps-stack-sm">
            <div className="ps-row">
              <Badge tone={gate.blocked ? "warn" : "zdr"}>
                {gate.blocked ? "Gated — Prerequisites Required" : "Matter Gate Cleared"}
              </Badge>
              <span className="ps-small ps-muted">
                Country-specific profiles remain fail-closed behind operator profile verification packs, foreign-filing clearances, and human counsel sign-off.
              </span>
            </div>
            {gateReasons.length > 0 && (
              <ul className="ps-small ps-muted" style={{ margin: 0, paddingLeft: "1.2rem" }}>
                {gateReasons.map((r, i) => (
                  <li key={i}>{typeof r === "string" ? r : `${r.code ?? "gate"}: ${r.message ?? ""}`}</li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      )}

      <div className="ps-grid-3">
        <Card title="PCT Chapter I (RO / ISA)" subtitle="Validate allowlisted Receiving Office & International Searching Authority pairs.">
          <label className="ps-field">
            <span className="ps-label">Receiving Office</span>
            <select className="ps-select" value={pctRo} onChange={(e) => setPctRo(e.target.value as "RO/US" | "RO/IN" | "RO/IB" | "RO/EP")}>
              <option value="RO/US">RO/US (USPTO)</option>
              <option value="RO/IN">RO/IN (IP India)</option>
              <option value="RO/IB">RO/IB (WIPO IB)</option>
              <option value="RO/EP">RO/EP (EPO)</option>
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">International Searching Authority</span>
            <select className="ps-select" value={pctIsa} onChange={(e) => setPctIsa(e.target.value as "ISA/US" | "ISA/EP" | "ISA/IN")}>
              <option value="ISA/US">ISA/US</option>
              <option value="ISA/EP">ISA/EP</option>
              <option value="ISA/IN">ISA/IN</option>
            </select>
          </label>
          <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={runPctPlan}>
            Evaluate PCT Profile
          </button>
        </Card>

        <Card title="EPO Structural Linter" subtitle="Rule 43 two-part claim structure, 15-claim fee threshold & Art. 123(2) check.">
          <label className="ps-field">
            <span className="ps-label">EPO Filing Route</span>
            <select className="ps-select" value={epoRoute} onChange={(e) => setEpoRoute(e.target.value as "euro_direct" | "euro_pct")}>
              <option value="euro_direct">Euro-Direct (EPC)</option>
              <option value="euro_pct">Euro-PCT Regional Phase</option>
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">Filing Language</span>
            <select className="ps-select" value={epoLanguage} onChange={(e) => setEpoLanguage(e.target.value as "EN" | "FR" | "DE")}>
              <option value="EN">EN — English</option>
              <option value="FR">FR — French</option>
              <option value="DE">DE — German</option>
            </select>
          </label>
          <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={runEpoCheck}>
            Run EPO Rule 43 / Art. 123(2) Check
          </button>
        </Card>

        <Card title="CN / JP / KR National Phase Handoff" subtitle="Prepare local-agent translation handoff packets (requires attached local agent External Guest; never auto-filed).">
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
            description="Configure PCT, EPO, or CN/JP/KR profiles above once your profile verification pack is enabled to generate profile-specific DOCX review bundles."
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
