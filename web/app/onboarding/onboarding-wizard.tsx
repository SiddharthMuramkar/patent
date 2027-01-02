"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, PageHeader } from "../components/ui";

type PolicyItem = {
  policyKey: string;
  version: string;
  jurisdiction: string;
  title: string;
  summary: string;
  citations: string[];
  requiredFor: string;
};

type ProfilePayload = {
  tenantId: string;
  tenantKind: "personal" | "firm";
  orgRole: string | null;
  userId: string;
  email: string;
  residenceJurisdiction: "US" | "IN" | "EU" | null;
  policyAcceptances: Array<{ policy_key: string; policy_version: string; jurisdiction: string; accepted_at: string }>;
  crossBorderDisclosures: Array<{ residence_jurisdiction: string; policy_version: string; accepted_at: string }>;
  clientAuthorityAttestations: Array<{ policy_version: string; created_at: string }>;
};

const SAMPLE_DISCLOSURE = [
  "Invention Title: Tabletop Lunar Regolith Optical Sorter",
  "Problem: Existing lunar simulant sorters rely on heavy centrifuges that cannot fit on benchtop test rigs and mix ilmenite grains with silicate fines.",
  "Architecture: A striped inclined vibrating ramp feeds regolith particles onto a matte sorting tray bounded by a resilient felt stop along the lower tray edge.",
  "Sensing & Actuation: A dual-band optical sensor positioned 40 mm above the tray measures reflectance contrast between ilmenite particles above 200 microns and basaltic fines, outputs an observable telemetry trace over a serial bus interface, and triggers a low-pressure pneumatic diverter valve within 12 milliseconds.",
  "Control Loop: A closed-loop microcontroller regulates ramp vibration frequency between 35 Hz and 55 Hz based on hopper flow rate so particles form a monolayer prior to optical inspection.",
  "Alternative Embodiments: An electrostatic deflector plate may substitute for the pneumatic valve in vacuum chambers; the felt stop may be replaced with a silicone bumper for wet mineral slurries.",
].join("\n\n");

export function OnboardingWizard({ userEmail }: { userEmail: string }) {
  const router = useRouter();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [profile, setProfile] = useState<ProfilePayload | null>(null);
  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [jurisdiction, setJurisdiction] = useState<"US" | "IN" | "EU">("US");
  const [uplChecked, setUplChecked] = useState(false);
  const [cbChecked, setCbChecked] = useState(false);
  const [caChecked, setCaChecked] = useState(false);
  const [matterTitle, setMatterTitle] = useState("");
  const [seedSample, setSeedSample] = useState(true);

  const loadState = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [pRes, polRes] = await Promise.all([
        fetch("/api/tenancy/profile"),
        fetch("/api/tenancy/compliance/policies"),
      ]);
      if (!pRes.ok) throw new Error("Unable to load your workspace profile.");
      const pData = (await pRes.json()) as ProfilePayload;
      setProfile(pData);
      if (pData.residenceJurisdiction) setJurisdiction(pData.residenceJurisdiction);
      if (polRes.ok) {
        const polData = (await polRes.json()) as PolicyItem[];
        setPolicies(Array.isArray(polData) ? polData : []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load onboarding data.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const effectiveJurisdiction = profile?.residenceJurisdiction ?? jurisdiction;
  const uplJurisdiction = effectiveJurisdiction === "IN" ? "IN" : "US";
  const uplPolicy = policies.find((p) => p.policyKey === "upl_clickthrough" && p.jurisdiction === uplJurisdiction)
    ?? policies.find((p) => p.policyKey.includes("upl"));
  const cbPolicy =
    effectiveJurisdiction === "IN" || effectiveJurisdiction === "EU"
      ? policies.find((p) => p.policyKey === "cross_border_us_only" && p.jurisdiction === effectiveJurisdiction)
        ?? policies.find((p) => p.policyKey.includes("cross_border") && p.jurisdiction === effectiveJurisdiction)
      : undefined;
  const caPolicy =
    profile?.tenantKind === "firm"
      ? policies.find((p) => p.policyKey === "mode_b_client_authority" && p.jurisdiction === "GLOBAL")
        ?? policies.find((p) => p.policyKey.includes("client_authority"))
      : undefined;

  const hasUpl = Boolean(
    profile?.policyAcceptances.some(
      (a) => a.policy_key === (uplPolicy?.policyKey ?? "upl_clickthrough") && a.jurisdiction === uplJurisdiction,
    ),
  );
  const needsCb = effectiveJurisdiction === "IN" || effectiveJurisdiction === "EU";
  const hasCb = !needsCb || Boolean(
    profile?.crossBorderDisclosures.some((d) => d.residence_jurisdiction === effectiveJurisdiction),
  );
  const needsCa = profile?.tenantKind === "firm";
  const hasCa = !needsCa || Boolean((profile?.clientAuthorityAttestations.length ?? 0) > 0);
  const allPoliciesAccepted = hasUpl && hasCb && hasCa;

  async function saveJurisdiction() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/tenancy/profile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ residenceJurisdiction: jurisdiction }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save residence jurisdiction.");
      await loadState();
      setNotice(`Residence jurisdiction saved (${jurisdiction}). Review your mandatory acknowledgments next.`);
      setStep(2);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save jurisdiction.");
    } finally {
      setBusy(false);
    }
  }

  async function acceptPolicies() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (!hasUpl) {
        if (!uplChecked) throw new Error("Please check the UPL & No Legal Advice acknowledgment box first.");
        if (!uplPolicy) throw new Error("UPL policy catalog is unavailable.");
        const res = await fetch("/api/tenancy/compliance/upl", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: uplPolicy.version, attestation: { acknowledged: true, source: "onboarding" } }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Failed to record UPL acknowledgment.");
      }
      if (needsCb && !hasCb) {
        if (!cbChecked) throw new Error("Please confirm the US-only cross-border processing disclosure.");
        if (!cbPolicy) throw new Error("Cross-border disclosure policy is unavailable.");
        const res = await fetch("/api/tenancy/compliance/cross-border", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: cbPolicy.version }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Failed to record cross-border disclosure.");
      }
      if (needsCa && !hasCa) {
        if (!caChecked) throw new Error("Please confirm Mode B client authority & ABA Formal Opinion 512 consent.");
        if (!caPolicy) throw new Error("Client authority policy is unavailable.");
        const res = await fetch("/api/tenancy/compliance/client-authority", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: caPolicy.version,
            clientAuthorityWarranted: true,
            zdrInformedConsent: true,
            attestation: { source: "onboarding" },
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Failed to record Mode B client authority attestation.");
      }
      await loadState();
      setNotice("All mandatory compliance acknowledgments recorded. You are ready to open your first matter.");
      setStep(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not record policy acceptances.");
    } finally {
      setBusy(false);
    }
  }

  async function launchMatter(useSample: boolean) {
    setBusy(true);
    setError(null);
    const title = useSample
      ? "Tabletop Lunar Regolith Optical Sorter"
      : matterTitle.trim();
    if (!title) {
      setError("Enter a matter title, or launch the pre-loaded sample matter.");
      setBusy(false);
      return;
    }
    try {
      const res = await fetch("/api/tenancy/matters", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not create matter.");
      const matterId = data.matterId as string;

      if (useSample || seedSample) {
        await fetch(`/api/tenancy/matters/${matterId}/uploads`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            filename: "inventor-disclosure-notes.txt",
            contentType: "text/plain",
            contentText: SAMPLE_DISCLOSURE,
          }),
        });
      }

      router.push(`/matters/${matterId}/compliance`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not launch matter.");
      setBusy(false);
    }
  }

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Guided Setup · 3 Steps"
        title={
          <>
            Configure your <em>patent studio.</em>
          </>
        }
        lead={`Signed in as ${userEmail}. Complete these three quick steps so every matter starts with accurate jurisdiction rules and compliance records.`}
        actions={
          <Link href="/workspace" className="ps-btn">
            Skip to Matters Dashboard
          </Link>
        }
      />

      <nav className="ps-stepper" aria-label="Onboarding steps">
        <button
          type="button"
          className="ps-step"
          aria-current={step === 1 ? "step" : undefined}
          onClick={() => setStep(1)}
        >
          <span className="ps-step-num">1</span>
          <span>Workspace & Jurisdiction</span>
          {profile?.residenceJurisdiction && <Badge tone="ok">Done</Badge>}
        </button>
        <button
          type="button"
          className="ps-step"
          aria-current={step === 2 ? "step" : undefined}
          onClick={() => setStep(2)}
        >
          <span className="ps-step-num">2</span>
          <span>Compliance Click-Throughs</span>
          {allPoliciesAccepted && <Badge tone="ok">Done</Badge>}
        </button>
        <button
          type="button"
          className="ps-step"
          aria-current={step === 3 ? "step" : undefined}
          onClick={() => setStep(3)}
        >
          <span className="ps-step-num">3</span>
          <span>Launch First Matter</span>
        </button>
      </nav>

      {error && (
        <Callout tone="error" title="Action needed" role="alert">
          {error}
        </Callout>
      )}
      {notice && (
        <Callout tone="ok" title="Saved" role="status">
          {notice}
        </Callout>
      )}

      {loading ? (
        <Card title="Loading workspace profile…">
          <p className="ps-muted">Checking tenancy mode, residence jurisdiction, and versioned compliance policies.</p>
        </Card>
      ) : step === 1 ? (
        <Card
          title="Step 1 — Workspace Mode & Residence Jurisdiction"
          subtitle="Determines which statutory notices and foreign-filing license checks apply to your account."
          action={
            <Badge tone="zdr">
              {profile?.tenantKind === "firm" ? "Mode B · Firm Organization" : "Mode A · Solo Personal Workspace"}
            </Badge>
          }
        >
          <div className="ps-callout ps-callout-info">
            <strong>{profile?.tenantKind === "firm" ? "Mode B (Law Firm / Organization)" : "Mode A (Solo Inventor / Personal)"}</strong>
            <span>
              {profile?.tenantKind === "firm"
                ? "Your matters are isolated inside your WorkOS organization with role-based permissions, ethical walls, and verified practitioner waivers."
                : "Your matters are strictly isolated to your personal account. You can hand off any matter to a verified firm later with full audit logging."}
            </span>
          </div>

          <fieldset style={{ border: 0, padding: 0, margin: 0 }} className="ps-stack-sm">
            <legend className="ps-label" style={{ marginBottom: "0.4rem" }}>
              Where do you reside?
            </legend>
            <div className="ps-grid-3">
              {(
                [
                  {
                    code: "US",
                    label: "United States (US)",
                    desc: "US UPL disclosure, USPTO 35 U.S.C. §184 FFL checks, and US entity status tracking.",
                  },
                  {
                    code: "IN",
                    label: "India (IN)",
                    desc: "India §39 foreign-filing license checks (Form 25 / India-first + 6 weeks) plus US-only processing disclosure.",
                  },
                  {
                    code: "EU",
                    label: "European Union (EU)",
                    desc: "US-only cross-border data processing disclosure and EPO / PCT profile readiness.",
                  },
                ] as const
              ).map((opt) => (
                <label
                  key={opt.code}
                  className="ps-card"
                  style={{
                    padding: "1rem",
                    cursor: "pointer",
                    borderColor: jurisdiction === opt.code ? "var(--accent)" : undefined,
                    background: jurisdiction === opt.code ? "var(--accent-soft)" : undefined,
                  }}
                >
                  <div className="ps-check" style={{ paddingTop: 0 }}>
                    <input
                      type="radio"
                      name="residenceJurisdiction"
                      value={opt.code}
                      checked={jurisdiction === opt.code}
                      onChange={() => setJurisdiction(opt.code)}
                    />
                    <div className="ps-stack-sm" style={{ gap: "0.25rem" }}>
                      <strong>{opt.label}</strong>
                      <span className="ps-muted ps-small">{opt.desc}</span>
                    </div>
                  </div>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="ps-row-between">
            <span className="ps-muted ps-small">You can update your residence jurisdiction anytime in Compliance.</span>
            <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={saveJurisdiction}>
              {busy ? "Saving…" : "Save Jurisdiction & Continue →"}
            </button>
          </div>
        </Card>
      ) : step === 2 ? (
        <Card
          title="Step 2 — Mandatory Compliance Acknowledgments"
          subtitle="Version-pinned legal disclosures stored in Postgres with timestamps and citations."
        >
          {!profile?.residenceJurisdiction ? (
            <Callout tone="warn" title="Declare your residence jurisdiction first">
              Return to Step 1 and save your residence jurisdiction before accepting jurisdiction-specific policies.
              <div style={{ marginTop: "0.6rem" }}>
                <button type="button" className="ps-btn ps-btn-sm" onClick={() => setStep(1)}>
                  ← Back to Step 1
                </button>
              </div>
            </Callout>
          ) : (
            <div className="ps-stack">
              <div className="ps-card ps-card-tint">
                <div className="ps-card-body">
                  <div className="ps-row-between">
                    <strong>{uplPolicy?.title ?? "Unauthorized Practice of Law (UPL) & No Legal Advice"}</strong>
                    {hasUpl ? <Badge tone="ok">Accepted ✓</Badge> : <Badge tone="warn">Required</Badge>}
                  </div>
                  <p className="ps-small ps-muted">
                    {uplPolicy?.summary ??
                      "Patent Studio is drafting assistance software for human review. It does not provide legal advice, create an attorney-client relationship, or replace a registered patent practitioner."}
                  </p>
                  {uplPolicy?.citations && (
                    <div className="ps-row">
                      {uplPolicy.citations.map((c) => (
                        <span key={c} className="ps-chip">
                          {c}
                        </span>
                      ))}
                    </div>
                  )}
                  {!hasUpl && (
                    <label className="ps-check">
                      <input
                        type="checkbox"
                        checked={uplChecked}
                        onChange={(e) => setUplChecked(e.target.checked)}
                      />
                      <span>
                        I understand Patent Studio does not provide legal advice and every draft requires human review before filing.
                      </span>
                    </label>
                  )}
                </div>
              </div>

              {needsCb && (
                <div className="ps-card ps-card-tint">
                  <div className="ps-card-body">
                    <div className="ps-row-between">
                      <strong>{cbPolicy?.title ?? `Cross-Border US-Only Processing Disclosure (${effectiveJurisdiction})`}</strong>
                      {hasCb ? <Badge tone="ok">Accepted ✓</Badge> : <Badge tone="warn">Required for {effectiveJurisdiction}</Badge>}
                    </div>
                    <p className="ps-small ps-muted">
                      {cbPolicy?.summary ??
                        "All matter storage and audited zero-data-retention model inference occur exclusively in US infrastructure."}
                    </p>
                    {!hasCb && (
                      <label className="ps-check">
                        <input
                          type="checkbox"
                          checked={cbChecked}
                          onChange={(e) => setCbChecked(e.target.checked)}
                        />
                        <span>
                          I acknowledge US-only processing and Audited ZDR terms for {effectiveJurisdiction} resident data.
                        </span>
                      </label>
                    )}
                  </div>
                </div>
              )}

              {needsCa && (
                <div className="ps-card ps-card-tint">
                  <div className="ps-card-body">
                    <div className="ps-row-between">
                      <strong>{caPolicy?.title ?? "Mode B Client Authority & ABA Formal Opinion 512 Consent"}</strong>
                      {hasCa ? <Badge tone="ok">Accepted ✓</Badge> : <Badge tone="warn">Required for Firms</Badge>}
                    </div>
                    <p className="ps-small ps-muted">
                      {caPolicy?.summary ??
                        "Confirm your firm has client authorization and informed consent for US Audited ZDR AI drafting tools."}
                    </p>
                    {!hasCa && (
                      <label className="ps-check">
                        <input
                          type="checkbox"
                          checked={caChecked}
                          onChange={(e) => setCaChecked(e.target.checked)}
                        />
                        <span>
                          I warrant client authority and informed ZDR consent consistent with ABA Formal Opinion 512.
                        </span>
                      </label>
                    )}
                  </div>
                </div>
              )}

              <div className="ps-row-between">
                <button type="button" className="ps-btn" onClick={() => setStep(1)}>
                  ← Back
                </button>
                {allPoliciesAccepted ? (
                  <button type="button" className="ps-btn ps-btn-primary" onClick={() => setStep(3)}>
                    Continue to Step 3 →
                  </button>
                ) : (
                  <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={acceptPolicies}>
                    {busy ? "Recording…" : "Record Acknowledgments & Continue →"}
                  </button>
                )}
              </div>
            </div>
          )}
        </Card>
      ) : (
        <div className="ps-grid-2">
          <Card
            title="Option A — Try Guided Sample Matter"
            subtitle="Fastest way to see all 6 stages end-to-end in under 2 minutes."
            tint
          >
            <p className="ps-small">
              Creates <strong>Tabletop Lunar Regolith Optical Sorter</strong> and pre-uploads an inventor disclosure
              note so you can test Stage 1 Compliance, Stage 2 KG extraction, Stage 3 Claims Freeze, Stage 4 Grounded
              Drafting, Stage 5 PDF/A-1b Drawings, and Stage 6 Dual-DOCX Filing Packages immediately.
            </p>
            <div>
              <button
                type="button"
                className="ps-btn ps-btn-primary"
                disabled={busy}
                onClick={() => launchMatter(true)}
              >
                {busy ? "Creating sample matter…" : "Create Sample Matter & Open Stage 1 →"}
              </button>
            </div>
          </Card>

          <Card
            title="Option B — Start Your Own Matter"
            subtitle="Give your patent matter a working title and enter Stage 1 Compliance."
          >
            <label className="ps-field">
              <span className="ps-label">Matter working title</span>
              <input
                type="text"
                className="ps-input"
                placeholder="e.g., Autonomous Optical Wafer Inspector"
                value={matterTitle}
                onChange={(e) => setMatterTitle(e.target.value)}
                maxLength={200}
              />
            </label>
            <label className="ps-check">
              <input
                type="checkbox"
                checked={seedSample}
                onChange={(e) => setSeedSample(e.target.checked)}
              />
              <span className="ps-small">Also attach a starter disclosure template note I can replace in Stage 2</span>
            </label>
            <div className="ps-row-between">
              <button type="button" className="ps-btn" onClick={() => setStep(2)}>
                ← Back
              </button>
              <button
                type="button"
                className="ps-btn ps-btn-primary"
                disabled={busy || matterTitle.trim().length === 0}
                onClick={() => launchMatter(false)}
              >
                {busy ? "Creating…" : "Create Matter & Open Stage 1 →"}
              </button>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
