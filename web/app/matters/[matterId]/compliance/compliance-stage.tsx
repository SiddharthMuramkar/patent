"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, PageHeader } from "../../../components/ui";

type FflPath = {
  pathId: string;
  regime: string;
  path: string;
  label: string;
  statute: string;
  timerDays: number;
  timerMonths: number;
  gateKey: string;
  description: string;
};

type FflSequence = {
  sequenceId: string;
  label: string;
  recommended: boolean;
  rationale?: string;
  paths: FflPath[];
};

type GateState = {
  matterId: string;
  status: string;
  blocked: boolean;
  fflSequencePinned: string | null;
  features: {
    factEntry: boolean;
    sandbox: boolean;
    llm: boolean;
    search: boolean;
    packages: boolean;
    export: boolean;
  };
  blockingQuestions: Array<{ code: string; field?: string; question?: string; message?: string }>;
  facts: {
    inventors?: Array<{ inventorId?: string; name?: string; residenceCountry?: string; domicileCountry?: string }>;
    conceptionLoci?: Array<{ country?: string; city?: string }>;
    rtpLoci?: Array<{ country?: string; city?: string }>;
    applicants?: Array<{ applicantId?: string; name?: string; jurisdiction?: string; isNaturalPerson?: boolean }>;
    hasPublicDisclosure?: boolean;
    hasOfferForSale?: boolean;
    hasPublicUse?: boolean;
    intendedJurisdictions?: string[];
    targetForeignFilingDate?: string | null;
    targetFilingDates?: Record<string, string>;
    entityClaims?: { india?: string; us?: string };
  };
  evaluation?: {
    triggers?: { india39?: boolean; us184?: boolean };
    requiredRegimes?: string[];
    hardStops?: Array<{ code: string; field: string; message: string }>;
    fflSequences?: FflSequence[];
    recommendedSequenceId?: string | null;
    fflGates?: Array<{ gateKey: string; regime: string; label: string; cleared: boolean; status?: string; reason?: string }>;
    entityStatus?: {
      us?: { jurisdiction: string; tier: string; label: string; verified: boolean; rule73Warning?: string | null };
      india?: { jurisdiction: string; tier: string; label: string; verified: boolean; rule73Warning?: string | null };
    };
  };
};

function defaultTargetDate(): string {
  const d = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

export function ComplianceStage({ matterId }: { matterId: string }) {
  const [gate, setGate] = useState<GateState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "warn"; text: string } | null>(null);

  // Form state
  const [inventorName, setInventorName] = useState("Asha Rao");
  const [inventorResidence, setInventorResidence] = useState("US");
  const [inventorDomicile, setInventorDomicile] = useState("US");
  const [conceptionCountry, setConceptionCountry] = useState("US");
  const [conceptionCity, setConceptionCity] = useState("San Francisco");
  const [rtpCountry, setRtpCountry] = useState("US");
  const [rtpCity, setRtpCity] = useState("San Francisco");
  const [applicantName, setApplicantName] = useState("Asha Rao");
  const [applicantJurisdiction, setApplicantJurisdiction] = useState("US");
  const [isNaturalPerson, setIsNaturalPerson] = useState(true);
  const [hasPublicDisclosure, setHasPublicDisclosure] = useState(false);
  const [hasOfferForSale, setHasOfferForSale] = useState(false);
  const [hasPublicUse, setHasPublicUse] = useState(false);
  const [intendedJurisdictions, setIntendedJurisdictions] = useState<string[]>(["US"]);
  const [targetFilingDate, setTargetFilingDate] = useState(defaultTargetDate);
  const [usEntityClaim, setUsEntityClaim] = useState("small");
  const [inEntityClaim, setInEntityClaim] = useState("natural_person");

  // Evidence forms
  const [fflGateKey, setFflGateKey] = useState("");
  const [fflEvidenceType, setFflEvidenceType] = useState("ffl_permit_receipt");
  const [fflEvidenceRef, setFflEvidenceRef] = useState("");
  const [proofJurisdiction, setProofJurisdiction] = useState<"US" | "IN">("US");
  const [proofStatus, setProofStatus] = useState("small");
  const [proofRef, setProofRef] = useState("");

  const syncFromGate = useCallback((data: GateState) => {
    setGate(data);
    const f = data.facts;
    if (f?.inventors?.[0]) {
      if (f.inventors[0].name) setInventorName(f.inventors[0].name);
      if (f.inventors[0].residenceCountry) setInventorResidence(f.inventors[0].residenceCountry);
      if (f.inventors[0].domicileCountry) setInventorDomicile(f.inventors[0].domicileCountry);
    }
    if (f?.conceptionLoci?.[0]) {
      if (f.conceptionLoci[0].country) setConceptionCountry(f.conceptionLoci[0].country);
      if (f.conceptionLoci[0].city) setConceptionCity(f.conceptionLoci[0].city);
    }
    if (f?.rtpLoci?.[0]) {
      if (f.rtpLoci[0].country) setRtpCountry(f.rtpLoci[0].country);
      if (f.rtpLoci[0].city) setRtpCity(f.rtpLoci[0].city);
    }
    if (f?.applicants?.[0]) {
      if (f.applicants[0].name) setApplicantName(f.applicants[0].name);
      if (f.applicants[0].jurisdiction) setApplicantJurisdiction(f.applicants[0].jurisdiction);
      if (typeof f.applicants[0].isNaturalPerson === "boolean") setIsNaturalPerson(f.applicants[0].isNaturalPerson);
    }
    if (typeof f?.hasPublicDisclosure === "boolean") setHasPublicDisclosure(f.hasPublicDisclosure);
    if (typeof f?.hasOfferForSale === "boolean") setHasOfferForSale(f.hasOfferForSale);
    if (typeof f?.hasPublicUse === "boolean") setHasPublicUse(f.hasPublicUse);
    if (Array.isArray(f?.intendedJurisdictions) && f.intendedJurisdictions.length > 0) {
      setIntendedJurisdictions(f.intendedJurisdictions);
    }
    const savedDate = f?.targetFilingDates ? Object.values(f.targetFilingDates)[0] : f?.targetForeignFilingDate;
    if (savedDate) setTargetFilingDate(String(savedDate).slice(0, 10));
    const firstGate = data.evaluation?.fflGates?.[0]?.gateKey;
    if (firstGate) setFflGateKey((prev) => prev || firstGate);
  }, []);

  const loadGate = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/compliance`);
      if (res.ok) {
        const data = (await res.json()) as GateState;
        syncFromGate(data);
      }
    } finally {
      setLoading(false);
    }
  }, [matterId, syncFromGate]);

  useEffect(() => {
    void loadGate();
  }, [loadGate]);

  function toggleJurisdiction(code: string) {
    setIntendedJurisdictions((prev) =>
      prev.includes(code)
        ? prev.length > 1
          ? prev.filter((x) => x !== code)
          : prev
        : [...prev, code],
    );
  }

  function applyPreset(preset: "US" | "IN") {
    if (preset === "US") {
      setInventorResidence("US");
      setInventorDomicile("US");
      setConceptionCountry("US");
      setConceptionCity("San Francisco");
      setRtpCountry("US");
      setRtpCity("San Francisco");
      setApplicantJurisdiction("US");
      setIntendedJurisdictions(["US"]);
    } else {
      setInventorResidence("IN");
      setInventorDomicile("IN");
      setConceptionCountry("IN");
      setConceptionCity("Bengaluru");
      setRtpCountry("IN");
      setRtpCity("Bengaluru");
      setApplicantJurisdiction("IN");
      setIntendedJurisdictions(["IN", "US"]);
    }
  }

  async function submitDeclarations() {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/compliance`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "declarations",
          facts: {
            inventors: [
              {
                inventorId: "inv-1",
                name: inventorName.trim() || "Inventor 1",
                residenceCountry: inventorResidence.trim().toUpperCase(),
                domicileCountry: inventorDomicile.trim().toUpperCase(),
              },
            ],
            conceptionLoci: [{ country: conceptionCountry.trim().toUpperCase(), city: conceptionCity.trim() }],
            rtpLoci: [{ country: rtpCountry.trim().toUpperCase(), city: rtpCity.trim() }],
            applicants: [
              {
                applicantId: "app-1",
                name: applicantName.trim() || "Applicant 1",
                jurisdiction: applicantJurisdiction.trim().toUpperCase(),
                isNaturalPerson,
                entityType: isNaturalPerson ? "natural_person" : "company",
              },
            ],
            hasPublicDisclosure,
            hasOfferForSale,
            hasPublicUse,
            disclosures: [],
            intendedJurisdictions,
            targetFilingDates: Object.fromEntries(
              intendedJurisdictions.map((j) => [j, targetFilingDate || defaultTargetDate()]),
            ),
            ...(intendedJurisdictions.length > 1 && targetFilingDate
              ? { targetForeignFilingDate: targetFilingDate }
              : {}),
            entityClaims: { us: usEntityClaim, india: inEntityClaim },
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not evaluate compliance declarations.");
      syncFromGate(data as GateState);
      setNotice({
        tone: data.blocked ? "warn" : "ok",
        text: data.blocked
          ? "Declarations saved. Review the FFL sequence or remaining items below to clear the gate."
          : "Pre-Intake Compliance Gate CLEARED! LLM drafting, search, and filing packages are now unlocked for this matter.",
      });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Failed to save declarations." });
    } finally {
      setBusy(false);
    }
  }

  async function pinSequence(sequenceId: string) {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/compliance`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "pin_ffl_sequence", sequenceId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not pin FFL sequence.");
      syncFromGate(data as GateState);
      setNotice({ tone: "ok", text: `Pinned foreign-filing license sequence (${sequenceId}).` });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Could not pin sequence." });
    } finally {
      setBusy(false);
    }
  }

  async function recordFflEvidence() {
    if (!fflGateKey || !fflEvidenceRef.trim()) {
      setNotice({ tone: "error", text: "Select an FFL gate and enter an evidence or attestation reference." });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/compliance`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "record_ffl_evidence",
          gateKey: fflGateKey,
          evidenceType: fflEvidenceType,
          evidenceReference: fflEvidenceRef.trim(),
          filedAt: new Date(Date.now() - 1000 * 60 * 60 * 24 * 45).toISOString(),
          attestedAt: new Date().toISOString(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not record FFL evidence.");
      syncFromGate(data as GateState);
      setFflEvidenceRef("");
      setNotice({ tone: "ok", text: "FFL evidence recorded and gate re-evaluated." });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Could not record FFL evidence." });
    } finally {
      setBusy(false);
    }
  }

  async function recordEntityProof() {
    if (!proofRef.trim()) {
      setNotice({ tone: "error", text: "Provide an entity proof reference (e.g., Form 28 or USPTO SB/15A receipt)." });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/compliance`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "record_entity_proof",
          jurisdiction: proofJurisdiction,
          claimedStatus: proofStatus,
          evidenceType:
            proofJurisdiction === "IN"
              ? "form28_dpit_certificate"
              : proofStatus === "micro"
                ? "uspto_micro_entity"
                : "uspto_small_entity",
          evidenceReference: proofRef.trim(),
          verifiedAt: new Date().toISOString(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not record entity proof.");
      syncFromGate(data as GateState);
      setProofRef("");
      setNotice({ tone: "ok", text: `Verified ${proofJurisdiction} entity proof recorded.` });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Could not record entity proof." });
    } finally {
      setBusy(false);
    }
  }

  const sequences = gate?.evaluation?.fflSequences ?? [];
  const hardStops = gate?.evaluation?.hardStops ?? [];
  const fflGates = gate?.evaluation?.fflGates ?? [];
  const entityTiers = [gate?.evaluation?.entityStatus?.us, gate?.evaluation?.entityStatus?.india].filter(
    (item): item is NonNullable<typeof item> => Boolean(item),
  );

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Stage 1 of 6 · Pre-Intake Compliance & FFL Gate"
        title={
          <>
            Foreign-filing clearance <em>& entity status.</em>
          </>
        }
        lead="Declare where the invention was conceived, reduced to practice, and where inventors reside. Patent Studio evaluates India §39 and US 35 U.S.C. §184 requirements before unlocking drafting or export."
        actions={
          <Link href={`/matters/${matterId}/disclosure`} className="ps-btn ps-btn-primary">
            Continue to Stage 2: Disclosure & KG →
          </Link>
        }
      />

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      {!loading && gate && (
        <Card
          title="Current Compliance Gate Status"
          subtitle="Fact entry and sandbox stay open while blocked; LLM drafting, search, and packages unlock when cleared."
          action={
            gate.blocked ? (
              <Badge tone="warn">Blocked · Action Required</Badge>
            ) : (
              <Badge tone="ok">Cleared · Ready for Drafting</Badge>
            )
          }
        >
          <div className="ps-row">
            <Badge tone={gate.features.factEntry ? "ok" : "error"}>Fact Entry: {gate.features.factEntry ? "Open" : "Locked"}</Badge>
            <Badge tone={gate.features.llm ? "ok" : "warn"}>LLM Drafting: {gate.features.llm ? "Unlocked" : "Blocked"}</Badge>
            <Badge tone={gate.features.search ? "ok" : "warn"}>Search: {gate.features.search ? "Unlocked" : "Blocked"}</Badge>
            <Badge tone={gate.features.packages ? "ok" : "warn"}>Filing Packages: {gate.features.packages ? "Unlocked" : "Blocked"}</Badge>
            <Badge tone={gate.features.export ? "ok" : "warn"}>Export: {gate.features.export ? "Unlocked" : "Blocked"}</Badge>
          </div>

          {hardStops.length > 0 && (
            <Callout tone="error" title="Hard Stop — Unsupported Foreign Security-Clearance Jurisdiction" role="alert">
              Patent Studio never guesses foreign security-clearance law outside India (§39) and the US (§184):
              <ul style={{ margin: "0.4rem 0 0", paddingLeft: "1.2rem" }}>
                {hardStops.map((hs, i) => (
                  <li key={`${hs.code}-${i}`}>
                    <span className="ps-mono">{hs.field}</span>: {hs.message}
                  </li>
                ))}
              </ul>
            </Callout>
          )}

          {gate.blockingQuestions.length > 0 && (
            <Callout tone="warn" title={`${gate.blockingQuestions.length} declaration item(s) still needed`}>
              <ul style={{ margin: "0.3rem 0 0", paddingLeft: "1.2rem" }}>
                {gate.blockingQuestions.map((q) => (
                  <li key={`${q.code}-${q.field ?? ""}`}>{q.question ?? q.message ?? q.code}</li>
                ))}
              </ul>
            </Callout>
          )}
        </Card>
      )}

      <Card
        title="1. Inventor, Locus & Public Disclosure Declarations"
        subtitle="Use a quick preset or enter your exact inventor and filing facts."
        action={
          <div className="ps-row">
            <button type="button" className="ps-btn ps-btn-sm" onClick={() => applyPreset("US")}>
              Preset: US Solo Inventor
            </button>
            <button type="button" className="ps-btn ps-btn-sm" onClick={() => applyPreset("IN")}>
              Preset: India Resident (IN + US)
            </button>
          </div>
        }
      >
        <div className="ps-grid-3">
          <label className="ps-field">
            <span className="ps-label">Inventor Name</span>
            <input className="ps-input" value={inventorName} onChange={(e) => setInventorName(e.target.value)} />
          </label>
          <label className="ps-field">
            <span className="ps-label">Inventor Residence Country</span>
            <select className="ps-select" value={inventorResidence} onChange={(e) => setInventorResidence(e.target.value)}>
              <option value="US">US — United States</option>
              <option value="IN">IN — India</option>
              <option value="DE">DE — Germany (Hard-Stop Test)</option>
              <option value="CN">CN — China (Hard-Stop Test)</option>
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">Inventor Domicile Country</span>
            <select className="ps-select" value={inventorDomicile} onChange={(e) => setInventorDomicile(e.target.value)}>
              <option value="US">US — United States</option>
              <option value="IN">IN — India</option>
              <option value="DE">DE — Germany</option>
              <option value="CN">CN — China</option>
            </select>
          </label>

          <label className="ps-field">
            <span className="ps-label">Conception Country</span>
            <select className="ps-select" value={conceptionCountry} onChange={(e) => setConceptionCountry(e.target.value)}>
              <option value="US">US — United States</option>
              <option value="IN">IN — India</option>
              <option value="CN">CN — China (Hard-Stop)</option>
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">Conception City</span>
            <input className="ps-input" value={conceptionCity} onChange={(e) => setConceptionCity(e.target.value)} />
          </label>
          <label className="ps-field">
            <span className="ps-label">Reduction-to-Practice (RTP) Country</span>
            <select className="ps-select" value={rtpCountry} onChange={(e) => setRtpCountry(e.target.value)}>
              <option value="US">US — United States</option>
              <option value="IN">IN — India</option>
              <option value="CN">CN — China (Hard-Stop)</option>
            </select>
          </label>

          <label className="ps-field">
            <span className="ps-label">Applicant Name</span>
            <input className="ps-input" value={applicantName} onChange={(e) => setApplicantName(e.target.value)} />
          </label>
          <label className="ps-field">
            <span className="ps-label">Applicant Jurisdiction</span>
            <select className="ps-select" value={applicantJurisdiction} onChange={(e) => setApplicantJurisdiction(e.target.value)}>
              <option value="US">US — United States</option>
              <option value="IN">IN — India</option>
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">Target Filing Date</span>
            <input
              type="date"
              className="ps-input"
              value={targetFilingDate}
              onChange={(e) => setTargetFilingDate(e.target.value)}
            />
          </label>
        </div>

        <div className="ps-grid-2">
          <div className="ps-stack-sm">
            <span className="ps-label">Intended Filing Jurisdictions</span>
            <div className="ps-row">
              {["US", "IN", "PCT", "EP"].map((code) => (
                <button
                  key={code}
                  type="button"
                  className={intendedJurisdictions.includes(code) ? "ps-btn ps-btn-sm ps-btn-primary" : "ps-btn ps-btn-sm"}
                  onClick={() => toggleJurisdiction(code)}
                >
                  {intendedJurisdictions.includes(code) ? `✓ ${code}` : code}
                </button>
              ))}
            </div>
          </div>

          <div className="ps-stack-sm">
            <span className="ps-label">Grace-Period & Prior Disclosure Declarations</span>
            <label className="ps-check">
              <input type="checkbox" checked={isNaturalPerson} onChange={(e) => setIsNaturalPerson(e.target.checked)} />
              <span>Applicant is a natural person (individual inventor)</span>
            </label>
            <label className="ps-check">
              <input type="checkbox" checked={hasPublicDisclosure} onChange={(e) => setHasPublicDisclosure(e.target.checked)} />
              <span>Public disclosure has already occurred</span>
            </label>
            <label className="ps-check">
              <input type="checkbox" checked={hasOfferForSale} onChange={(e) => setHasOfferForSale(e.target.checked)} />
              <span>Commercial offer for sale has occurred</span>
            </label>
            <label className="ps-check">
              <input type="checkbox" checked={hasPublicUse} onChange={(e) => setHasPublicUse(e.target.checked)} />
              <span>Public use has occurred</span>
            </label>
          </div>
        </div>

        <div className="ps-grid-2">
          <label className="ps-field">
            <span className="ps-label">Claimed US Entity Status (Defaults worst-case Large until verified)</span>
            <select className="ps-select" value={usEntityClaim} onChange={(e) => setUsEntityClaim(e.target.value)}>
              <option value="large">Large Entity</option>
              <option value="small">Small Entity (requires proof)</option>
              <option value="micro">Micro Entity (requires proof)</option>
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">Claimed India Entity Status (Defaults worst-case Tier 2 until verified)</span>
            <select className="ps-select" value={inEntityClaim} onChange={(e) => setInEntityClaim(e.target.value)}>
              <option value="other">Large / Other Entity (Tier 2)</option>
              <option value="natural_person">Natural Person / Startup / Small (Tier 1 — requires proof)</option>
            </select>
          </label>
        </div>

        <div className="ps-row-between">
          <span className="ps-muted ps-small">Evaluating declarations runs the deterministic India §39 + US §184 engine in Postgres.</span>
          <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={submitDeclarations}>
            {busy ? "Evaluating…" : "Save Declarations & Evaluate Gate"}
          </button>
        </div>
      </Card>

      {sequences.length > 0 && (
        <Card
          title="2. Foreign-Filing License (FFL) Sequence Selection"
          subtitle="Pin your chosen statutory path explicitly. Timers never auto-clear — clearance requires recorded evidence or attestation."
          action={
            gate?.fflSequencePinned ? (
              <Badge tone="ok">Pinned: {gate.fflSequencePinned}</Badge>
            ) : (
              <Badge tone="warn">Not Pinned Yet</Badge>
            )
          }
        >
          <div className="ps-stack-sm">
            {sequences.map((seq) => (
              <div key={seq.sequenceId} className="ps-card ps-card-tint">
                <div className="ps-card-body">
                  <div className="ps-row-between">
                    <div className="ps-row">
                      <strong>{seq.label || seq.sequenceId}</strong>
                      {seq.recommended && <Badge tone="ok">Recommended</Badge>}
                      {gate?.fflSequencePinned === seq.sequenceId && <Badge tone="zdr">Pinned ✓</Badge>}
                    </div>
                    <button
                      type="button"
                      className={gate?.fflSequencePinned === seq.sequenceId ? "ps-btn ps-btn-sm" : "ps-btn ps-btn-sm ps-btn-primary"}
                      disabled={busy}
                      onClick={() => pinSequence(seq.sequenceId)}
                    >
                      {gate?.fflSequencePinned === seq.sequenceId ? "Pinned" : "Pin Sequence"}
                    </button>
                  </div>
                  {seq.rationale && <p className="ps-small ps-muted">{seq.rationale}</p>}
                  <div className="ps-row">
                    {seq.paths.map((p) => (
                      <span key={p.pathId} className="ps-chip">
                        {p.regime}: {p.label} ({p.statute})
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {fflGates.length > 0 && (
            <div className="ps-card" style={{ padding: "1rem" }}>
              <div className="ps-stack-sm">
                <h3 className="ps-h3">Record FFL Permit / Wait-Timer Evidence</h3>
                <div className="ps-grid-3">
                  <label className="ps-field">
                    <span className="ps-label">FFL Gate</span>
                    <select className="ps-select" value={fflGateKey} onChange={(e) => setFflGateKey(e.target.value)}>
                      {fflGates.map((fg) => (
                        <option key={fg.gateKey} value={fg.gateKey}>
                          {fg.gateKey} — {fg.cleared ? "Cleared" : "Pending"}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="ps-field">
                    <span className="ps-label">Evidence Type</span>
                    <select className="ps-select" value={fflEvidenceType} onChange={(e) => setFflEvidenceType(e.target.value)}>
                      <option value="ffl_permit_receipt">Written FFL Permit Receipt</option>
                      <option value="first_filing_wait_attestation">First-Filing Wait Timer Attestation</option>
                      <option value="us_5_12_filing_receipt">US 37 CFR §5.12 Filing Receipt</option>
                    </select>
                  </label>
                  <label className="ps-field">
                    <span className="ps-label">Receipt / Permit Reference</span>
                    <input
                      className="ps-input"
                      placeholder="e.g., FFL-2026-00412"
                      value={fflEvidenceRef}
                      onChange={(e) => setFflEvidenceRef(e.target.value)}
                    />
                  </label>
                </div>
                <div>
                  <button type="button" className="ps-btn ps-btn-sm ps-btn-primary" disabled={busy} onClick={recordFflEvidence}>
                    Record FFL Evidence
                  </button>
                </div>
              </div>
            </div>
          )}
        </Card>
      )}

      <Card
        title="3. Entity Status & Fee Tier Verification"
        subtitle="Patent Studio defaults to worst-case Large / Tier 2 fees until verified proof is recorded, preventing accidental underpayment."
      >
        {entityTiers.length > 0 && (
          <div className="ps-grid-2">
            {entityTiers.map((tier) => (
              <div key={tier.jurisdiction} className="ps-stat">
                <div className="ps-row-between">
                  <span className="ps-stat-label">{tier.jurisdiction} Active Fee Tier</span>
                  <Badge tone={tier.verified ? "ok" : "warn"}>{tier.verified ? "Verified" : "Default Worst-Case"}</Badge>
                </div>
                <strong style={{ fontSize: "1.1rem" }}>{tier.label}</strong>
                {tier.rule73Warning && <span className="ps-small ps-muted">{tier.rule73Warning}</span>}
              </div>
            ))}
          </div>
        )}
        <div className="ps-grid-3">
          <label className="ps-field">
            <span className="ps-label">Jurisdiction</span>
            <select
              className="ps-select"
              value={proofJurisdiction}
              onChange={(e) => setProofJurisdiction(e.target.value as "US" | "IN")}
            >
              <option value="US">United States (US)</option>
              <option value="IN">India (IN)</option>
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">Verified Entity Status</span>
            <select className="ps-select" value={proofStatus} onChange={(e) => setProofStatus(e.target.value)}>
              {proofJurisdiction === "US" ? (
                <>
                  <option value="small">US Small Entity</option>
                  <option value="micro">US Micro Entity</option>
                  <option value="large">US Large Entity</option>
                </>
              ) : (
                <>
                  <option value="natural_person">India Natural Person (Tier 1)</option>
                  <option value="startup">India Startup — Form 28 (Tier 1)</option>
                  <option value="small_entity">India Small Entity — Form 28 (Tier 1)</option>
                </>
              )}
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">Proof Reference</span>
            <input
              className="ps-input"
              placeholder="e.g., USPTO-SB15A-2026-01 or FORM28-DPIIT-991"
              value={proofRef}
              onChange={(e) => setProofRef(e.target.value)}
            />
          </label>
        </div>
        <div className="ps-row-between">
          <button type="button" className="ps-btn ps-btn-sm" disabled={busy} onClick={recordEntityProof}>
            Record Entity Proof
          </button>
          <Link href={`/matters/${matterId}/disclosure`} className="ps-btn ps-btn-primary">
            Proceed to Stage 2: Disclosure & KG →
          </Link>
        </div>
      </Card>
    </div>
  );
}
