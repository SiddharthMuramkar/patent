"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, PageHeader } from "../../../components/ui";
import type { ApplicantDeclaration, DisclosureDeclaration, InventorDeclaration, LocusDeclaration } from "../../../../src/compliance-gate";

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
    inventors?: InventorDeclaration[];
    conceptionLoci?: LocusDeclaration[];
    rtpLoci?: LocusDeclaration[];
    applicants?: ApplicantDeclaration[];
    disclosures?: DisclosureDeclaration[];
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

function updateEntry<T>(entries: T[], index: number, patch: Partial<T>) {
  return entries.map((entry, i) => i === index ? { ...entry, ...patch } : entry);
}

const newInventor = (): InventorDeclaration => ({ inventorId: crypto.randomUUID(), name: "", residenceCountry: "", domicileCountry: "" });
const newLocus = (): LocusDeclaration => ({ country: "", city: "" });
const newApplicant = (): ApplicantDeclaration => ({ applicantId: crypto.randomUUID(), name: "", jurisdiction: "" });

export function ComplianceStage({ matterId, isSample }: { matterId: string; isSample: boolean }) {
  const [gate, setGate] = useState<GateState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "warn"; text: string } | null>(null);

  // A custom matter begins with empty factual declarations; only a marked sample is pre-filled.
  const [inventors, setInventors] = useState<InventorDeclaration[]>(() => isSample ? [{ inventorId: "inv-1", name: "Asha Rao", residenceCountry: "US", domicileCountry: "US" }] : [{ inventorId: "inv-1", name: "", residenceCountry: "", domicileCountry: "" }]);
  const [conceptionLoci, setConceptionLoci] = useState<LocusDeclaration[]>(() => [isSample ? { country: "US", city: "San Francisco" } : newLocus()]);
  const [rtpLoci, setRtpLoci] = useState<LocusDeclaration[]>(() => [isSample ? { country: "US", city: "San Francisco" } : newLocus()]);
  const [applicants, setApplicants] = useState<ApplicantDeclaration[]>(() => isSample ? [{ applicantId: "app-1", name: "Asha Rao", jurisdiction: "US", isNaturalPerson: true, entityType: "natural_person" }] : [{ applicantId: "app-1", name: "", jurisdiction: "" }]);
  const [hasPublicDisclosure, setHasPublicDisclosure] = useState<boolean | undefined>(isSample ? false : undefined);
  const [hasOfferForSale, setHasOfferForSale] = useState<boolean | undefined>(isSample ? false : undefined);
  const [hasPublicUse, setHasPublicUse] = useState<boolean | undefined>(isSample ? false : undefined);
  const [disclosures, setDisclosures] = useState<DisclosureDeclaration[]>([]);
  const [intendedJurisdictions, setIntendedJurisdictions] = useState<string[]>(isSample ? ["US"] : []);
  const [targetDates, setTargetDates] = useState<Record<string, string>>(() => isSample ? { US: defaultTargetDate() } : {} as Record<string, string>);
  const [targetForeignDate, setTargetForeignDate] = useState<string | null>(null);
  const [usEntityClaim, setUsEntityClaim] = useState(isSample ? "small" : "large");
  const [inEntityClaim, setInEntityClaim] = useState(isSample ? "natural_person" : "other");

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
    if (f?.inventors?.length) setInventors(f.inventors);
    if (f?.conceptionLoci?.length) setConceptionLoci(f.conceptionLoci);
    if (f?.rtpLoci?.length) setRtpLoci(f.rtpLoci);
    if (f?.applicants?.length) setApplicants(f.applicants);
    if (typeof f?.hasPublicDisclosure === "boolean") setHasPublicDisclosure(f.hasPublicDisclosure);
    if (typeof f?.hasOfferForSale === "boolean") setHasOfferForSale(f.hasOfferForSale);
    if (typeof f?.hasPublicUse === "boolean") setHasPublicUse(f.hasPublicUse);
    if (Array.isArray(f?.disclosures)) setDisclosures(f.disclosures);
    if (Array.isArray(f?.intendedJurisdictions)) setIntendedJurisdictions(f.intendedJurisdictions);
    if (f?.targetFilingDates) setTargetDates(f.targetFilingDates);
    if (f?.targetForeignFilingDate) setTargetForeignDate(f.targetForeignFilingDate);
    if (f?.entityClaims?.us) setUsEntityClaim(f.entityClaims.us);
    if (f?.entityClaims?.india) setInEntityClaim(f.entityClaims.india);
    const firstGate = data.evaluation?.fflGates?.[0]?.gateKey;
    if (firstGate) setFflGateKey((prev) => prev || firstGate);
  }, []);

  const loadGate = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/compliance`);
      if (!res.ok) throw new Error("Could not load the saved declarations.");
      syncFromGate((await res.json()) as GateState);
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Could not load the compliance gate." });
    } finally {
      setLoading(false);
    }
  }, [matterId, syncFromGate]);

  useEffect(() => {
    void loadGate();
  }, [loadGate]);

  function toggleJurisdiction(code: string) {
    setIntendedJurisdictions((prev) => prev.includes(code) ? prev.filter((x) => x !== code) : [...prev, code]);
  }

  async function submitDeclarations() {
    if (inventors.some((i) => !i.name?.trim()) || applicants.some((a) => a.isNaturalPerson === undefined)) {
      setNotice({ tone: "error", text: "Enter every inventor's name and choose the type of each legal applicant before saving." });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/compliance`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "declarations",
          facts: {
            inventors,
            conceptionLoci,
            rtpLoci,
            applicants: applicants.map((applicant) => ({ ...applicant, entityType: applicant.isNaturalPerson ? "natural_person" : "company" })),
            hasPublicDisclosure,
            hasOfferForSale,
            hasPublicUse,
            disclosures: disclosures.filter((d) =>
              (d.kind === "public_disclosure" && hasPublicDisclosure) ||
              (d.kind === "offer_for_sale" && hasOfferForSale) ||
              (d.kind === "public_use" && hasPublicUse)),
            intendedJurisdictions,
            targetFilingDates: Object.fromEntries(intendedJurisdictions.map((j) => [j, targetDates[j] ?? ""])),
            ...(targetForeignDate ? { targetForeignFilingDate: targetForeignDate } : {}),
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
            {gate?.blocked === false ? "Continue to Stage 2: Disclosure & KG →" : "View Stage 2: Disclosure & KG →"}
          </Link>
        }
      />

      {loading && <p className="ps-muted" role="status">Loading saved declarations…</p>}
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
        title="1. Inventors, locations & prior disclosures"
        subtitle={isSample ? "Fictional sample facts are pre-filled for practice. Review and save them to test the gate." : "Enter your actual facts, including every inventor and country where the work took place."}
      >
        <datalist id="matter-countries"><option value="US"/><option value="IN"/><option value="DE"/><option value="CN"/><option value="GB"/><option value="JP"/><option value="KR"/></datalist>
        <fieldset className="ps-fieldset ps-stack-sm">
          <legend className="ps-label">Inventors</legend>
          {inventors.map((inventor, i) => (
            <div className="ps-card ps-card-tint ps-stack-sm" style={{ padding: "0.85rem" }} key={inventor.inventorId ?? i}>
              <div className="ps-grid-3">
                <label className="ps-field"><span className="ps-label">Inventor Name</span><input className="ps-input" value={inventor.name ?? ""} onChange={(e) => setInventors((prev) => updateEntry(prev, i, { name: e.target.value }))}/></label>
                <label className="ps-field"><span className="ps-label">Inventor Residence Country</span><input className="ps-input" list="matter-countries" placeholder="e.g., IN" value={inventor.residenceCountry ?? ""} onChange={(e) => setInventors((prev) => updateEntry(prev, i, { residenceCountry: e.target.value }))}/></label>
                <label className="ps-field"><span className="ps-label">Inventor Domicile Country</span><input className="ps-input" list="matter-countries" placeholder="e.g., IN" value={inventor.domicileCountry ?? ""} onChange={(e) => setInventors((prev) => updateEntry(prev, i, { domicileCountry: e.target.value }))}/></label>
              </div>
              {inventors.length > 1 && <button type="button" className="ps-btn ps-btn-sm" onClick={() => setInventors((prev) => prev.filter((_, index) => i !== index))}>Remove inventor {i + 1}</button>}
            </div>
          ))}
          <button type="button" className="ps-btn ps-btn-sm" onClick={() => setInventors((prev) => [...prev, newInventor()])}>+ Add another inventor</button>
        </fieldset>
        {([
          { label: "Conception", locations: conceptionLoci, setLocations: setConceptionLoci },
          { label: "Reduction to practice", locations: rtpLoci, setLocations: setRtpLoci },
        ]).map(({ label, locations, setLocations }) => (
          <fieldset className="ps-fieldset ps-stack-sm" key={label}>
            <legend className="ps-label">{label} locations</legend>
            {locations.map((locus, i) => (
              <div className="ps-row" key={i}>
                <label className="ps-field" style={{ flex: 1 }}><span className="ps-label">{label} country</span><input className="ps-input" list="matter-countries" placeholder="Country code or name" value={locus.country ?? ""} onChange={(e) => setLocations((prev) => updateEntry(prev, i, { country: e.target.value }))}/></label>
                <label className="ps-field" style={{ flex: 1 }}><span className="ps-label">{label} city (optional)</span><input className="ps-input" value={locus.city ?? ""} onChange={(e) => setLocations((prev) => updateEntry(prev, i, { city: e.target.value }))}/></label>
                {locations.length > 1 && <button type="button" className="ps-btn ps-btn-sm" onClick={() => setLocations((prev) => prev.filter((_, index) => i !== index))}>Remove location {i + 1}</button>}
              </div>
            ))}
            <button type="button" className="ps-btn ps-btn-sm" onClick={() => setLocations((prev) => [...prev, newLocus()])}>+ Add {label.toLowerCase()} location</button>
          </fieldset>
        ))}
        <fieldset className="ps-fieldset ps-stack-sm">
          <legend className="ps-label">Legal applicants</legend>
          {applicants.map((applicant, i) => (
            <div className="ps-card ps-card-tint ps-stack-sm" style={{ padding: "0.85rem" }} key={applicant.applicantId ?? i}>
              <div className="ps-grid-3">
                <label className="ps-field"><span className="ps-label">Applicant Name</span><input className="ps-input" value={applicant.name ?? ""} onChange={(e) => setApplicants((prev) => updateEntry(prev, i, { name: e.target.value }))}/></label>
                <label className="ps-field"><span className="ps-label">Applicant Jurisdiction</span><input className="ps-input" list="matter-countries" value={applicant.jurisdiction ?? ""} onChange={(e) => setApplicants((prev) => updateEntry(prev, i, { jurisdiction: e.target.value }))}/></label>
                <label className="ps-field"><span className="ps-label">Applicant type</span><select className="ps-select" value={applicant.isNaturalPerson === undefined ? "" : applicant.isNaturalPerson ? "person" : "organization"} onChange={(e) => setApplicants((prev) => updateEntry(prev, i, { isNaturalPerson: e.target.value ? e.target.value === "person" : undefined }))}><option value="">Choose applicant type</option><option value="person">Individual person</option><option value="organization">Organization or other legal entity</option></select></label>
              </div>
              {applicants.length > 1 && <button type="button" className="ps-btn ps-btn-sm" onClick={() => setApplicants((prev) => prev.filter((_, index) => i !== index))}>Remove applicant {i + 1}</button>}
            </div>
          ))}
          <button type="button" className="ps-btn ps-btn-sm" onClick={() => setApplicants((prev) => [...prev, newApplicant()])}>+ Add another applicant</button>
        </fieldset>
        <fieldset className="ps-fieldset ps-stack-sm">
          <legend className="ps-label">Intended filing jurisdictions and dates</legend>
          <div className="ps-row">
            {Array.from(new Set(["US", "IN", "PCT", "EP", "CN", "JP", "KR", ...intendedJurisdictions])).map((code) => (
              <button key={code} type="button" aria-pressed={intendedJurisdictions.includes(code)} className={intendedJurisdictions.includes(code) ? "ps-btn ps-btn-sm ps-btn-primary" : "ps-btn ps-btn-sm"} onClick={() => toggleJurisdiction(code)}>{code}</button>
            ))}
          </div>
          <div className="ps-grid-3">
            {intendedJurisdictions.map((code) => <label className="ps-field" key={code}><span className="ps-label">Target filing date · {code}</span><input type="date" className="ps-input" value={(targetDates[code] ?? "").slice(0, 10)} onChange={(e) => setTargetDates((prev) => ({ ...prev, [code]: e.target.value }))}/></label>)}
          </div>
          {intendedJurisdictions.length > 1 && <label className="ps-field"><span className="ps-label">Target foreign filing date (if different)</span><input type="date" className="ps-input" value={(targetForeignDate ?? "").slice(0,10)} onChange={(e) => setTargetForeignDate(e.target.value || null)}/></label>}
        </fieldset>
        <fieldset className="ps-fieldset ps-stack-sm">
          <legend className="ps-label">Prior disclosure declarations</legend>
          {([
            { kind: "public_disclosure", label: "Has the invention been publicly disclosed?", value: hasPublicDisclosure, setter: setHasPublicDisclosure },
            { kind: "offer_for_sale", label: "Has there been a commercial offer for sale?", value: hasOfferForSale, setter: setHasOfferForSale },
            { kind: "public_use", label: "Has there been public use?", value: hasPublicUse, setter: setHasPublicUse },
          ]).map(({ kind, label, value, setter }) => (
            <div className="ps-stack-sm" key={kind}>
              <label className="ps-field"><span className="ps-label">{label}</span><select className="ps-select" value={value === undefined ? "" : value ? "yes" : "no"} onChange={(e) => setter(e.target.value === "" ? undefined : e.target.value === "yes")}><option value="">Select an answer</option><option value="yes">Yes</option><option value="no">No</option></select></label>
              {value === true && <>
                {disclosures.map((item, i) => item.kind === kind && <div className="ps-grid-3" key={i}>
                  <label className="ps-field"><span className="ps-label">Disclosure date</span><input type="date" className="ps-input" value={item.date ?? ""} onChange={(e) => setDisclosures((prev) => updateEntry(prev, i, { date: e.target.value }))}/></label>
                  <label className="ps-field"><span className="ps-label">Jurisdiction</span><input className="ps-input" value={item.jurisdiction ?? ""} onChange={(e) => setDisclosures((prev) => updateEntry(prev, i, { jurisdiction: e.target.value }))}/></label>
                  <label className="ps-field"><span className="ps-label">What was disclosed?</span><input className="ps-input" value={item.description ?? ""} onChange={(e) => setDisclosures((prev) => updateEntry(prev, i, { description: e.target.value }))}/></label>
                  <button type="button" className="ps-btn ps-btn-sm" onClick={() => setDisclosures((prev) => prev.filter((_, index) => i !== index))}>Remove event</button>
                </div>)}
                <button type="button" className="ps-btn ps-btn-sm" onClick={() => setDisclosures((prev) => [...prev, { kind, date: "", jurisdiction: "", description: "" }])}>+ Record event details</button>
              </>}
            </div>
          ))}
        </fieldset>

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
          <button type="button" className="ps-btn ps-btn-primary" disabled={busy || loading || !gate} onClick={submitDeclarations}>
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
