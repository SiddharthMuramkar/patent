"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader, formatShortDate } from "../../../components/ui";

type IdsRef = {
  referenceId?: string;
  publicationNumber?: string;
  normalizedPublicationNumber?: string;
  title?: string;
  framingCitation?: string;
  promotionMode?: string;
  promotedAt?: string;
};

type Counterpart = {
  counterpartId?: string;
  countryCode?: string;
  applicationNumber?: string;
  filingDate?: string;
  status?: string;
};

function computeIdsSizeFee(count: number): { tier: string; feeUsd: number } {
  if (count <= 50) return { tier: "0–50 references (37 CFR §1.17(v)(1))", feeUsd: 0 };
  if (count <= 100) return { tier: "51–100 references (37 CFR §1.17(v)(1))", feeUsd: 200 };
  if (count <= 200) return { tier: "101–200 references (37 CFR §1.17(v)(2))", feeUsd: 500 };
  return { tier: ">200 references (37 CFR §1.17(v)(3))", feeUsd: 800 };
}

export function IdsStage({ matterId, isSample }: { matterId: string; isSample: boolean }) {
  const [refs, setRefs] = useState<IdsRef[]>([]);
  const [counterparts, setCounterparts] = useState<Counterpart[]>([]);
  const [submissions, setSubmissions] = useState<Array<Record<string, unknown>>>([]);
  const [docNumber, setDocNumber] = useState(isSample ? "US-2024-0198421-A1" : "");
  const [refTitle, setRefTitle] = useState(isSample ? "Optical Mineral Classifier" : "");
  const [refKind, setRefKind] = useState("us_patent_publication");
  const [cpCountry, setCpCountry] = useState("EP");
  const [cpAppNum, setCpAppNum] = useState(isSample ? "EP26154321.0" : "");
  const [cpDate, setCpDate] = useState(() => isSample ? new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) : "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const loadAll = useCallback(async () => {
    const [rRes, cRes, sRes] = await Promise.all([
      fetch(`/api/tenancy/matters/${matterId}/ids/references`),
      fetch(`/api/tenancy/matters/${matterId}/ids/counterparts`),
      fetch(`/api/tenancy/matters/${matterId}/ids/submissions`),
    ]);
    if (rRes.ok) {
      const d = await rRes.json();
      setRefs(Array.isArray(d) ? d : Array.isArray(d.references) ? d.references : []);
    }
    if (cRes.ok) {
      const d = await cRes.json();
      setCounterparts(Array.isArray(d) ? d : Array.isArray(d.counterparts) ? d.counterparts : []);
    }
    if (sRes.ok) {
      const d = await sRes.json();
      setSubmissions(Array.isArray(d) ? d : Array.isArray(d.submissions) ? d.submissions : []);
    }
  }, [matterId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function addReference() {
    if (!docNumber.trim()) return;
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/tenancy/matters/${matterId}/ids/references`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nonAdviceNotice: true,
        jurisdiction: "US",
        reference: {
          publicationNumber: docNumber.trim(),
          title: refTitle.trim() || docNumber.trim(),
          kind: refKind,
        },
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || "Could not add IDS reference." });
      return;
    }
    setNotice({ tone: "ok", text: `Added ${docNumber.trim()} to IDS ledger under 37 CFR §1.97(h) no-materiality framing.` });
    await loadAll();
  }

  async function addCounterpart() {
    if (!cpAppNum.trim() || !cpDate) return;
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/tenancy/matters/${matterId}/ids/counterparts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        countryCode: cpCountry.trim().toUpperCase(),
        applicationNumber: cpAppNum.trim(),
        filingDate: cpDate,
        status: "pending",
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: data.error || "Could not record foreign counterpart." });
      return;
    }
    setNotice({ tone: "ok", text: `Recorded ${cpCountry} counterpart ${cpAppNum} for India Form 3 (§8(1)) tracking.` });
    await loadAll();
  }

  const sizeFee = computeIdsSizeFee(refs.length);

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Duty of Disclosure · USPTO IDS & India Form 3"
        title={
          <>
            IDS ledger <em>& foreign counterparts.</em>
          </>
        }
        lead="Track prior-art references staged from the Air-Gapped Search Sandbox or entered manually, monitor USPTO 37 CFR §1.17(v) size-fee tiers, and maintain India §8 Form 3 foreign counterpart schedules."
        actions={
          <Link href="/search" className="ps-btn">
            Open Air-Gapped Search Sandbox →
          </Link>
        }
      />

      <Callout tone="info" title="37 CFR §1.97(h) No-Materiality Admission Framing">
        Inclusion of a reference in this IDS ledger is NOT an admission that the cited information is material to
        patentability or qualifies as prior art. Only a registered practitioner may make final materiality judgments.
      </Callout>

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      <div className="ps-grid-3">
        <div className="ps-stat">
          <span className="ps-stat-label">Cumulative IDS References</span>
          <span className="ps-stat-value">{refs.length}</span>
        </div>
        <div className="ps-stat">
          <span className="ps-stat-label">37 CFR §1.17(v) Size Fee</span>
          <span className="ps-stat-value">${sizeFee.feeUsd}</span>
          <span className="ps-small ps-muted">{sizeFee.tier}</span>
        </div>
        <div className="ps-stat">
          <span className="ps-stat-label">Form 3 Counterparts / Submissions</span>
          <span className="ps-stat-value">
            {counterparts.length} · {submissions.length}
          </span>
        </div>
      </div>

      <div className="ps-grid-2">
        <Card title="Add Prior-Art Reference to IDS Ledger" subtitle="Manually record a patent publication or NPL citation.">
          <div className="ps-grid-2">
            <label className="ps-field">
              <span className="ps-label">Reference Kind</span>
              <select className="ps-select" value={refKind} onChange={(e) => setRefKind(e.target.value)}>
                <option value="us_patent_publication">US Patent / Publication</option>
                <option value="foreign_patent">Foreign Patent Document</option>
                <option value="non_patent_literature">Non-Patent Literature (NPL)</option>
              </select>
            </label>
            <label className="ps-field">
              <span className="ps-label">Citation / Document Number</span>
              <input className="ps-input" value={docNumber} onChange={(e) => setDocNumber(e.target.value)} />
            </label>
          </div>
          <label className="ps-field">
            <span className="ps-label">Reference Title / Bibliographic Label</span>
            <input className="ps-input" value={refTitle} onChange={(e) => setRefTitle(e.target.value)} />
          </label>
          <div>
            <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={addReference}>
              Promote to IDS Ledger
            </button>
          </div>
        </Card>

        <Card title="India §8 Form 3 Foreign Counterpart" subtitle="Track corresponding foreign filings within the statutory 6-month window.">
          <div className="ps-grid-3">
            <label className="ps-field">
              <span className="ps-label">Country</span>
              <input className="ps-input" value={cpCountry} onChange={(e) => setCpCountry(e.target.value)} maxLength={4} />
            </label>
            <label className="ps-field">
              <span className="ps-label">Application #</span>
              <input className="ps-input" value={cpAppNum} onChange={(e) => setCpAppNum(e.target.value)} />
            </label>
            <label className="ps-field">
              <span className="ps-label">Filing Date</span>
              <input type="date" className="ps-input" value={cpDate} onChange={(e) => setCpDate(e.target.value)} />
            </label>
          </div>
          <div>
            <button type="button" className="ps-btn" disabled={busy} onClick={addCounterpart}>
              Record Form 3 Counterpart
            </button>
          </div>
        </Card>
      </div>

      <Card title={`Cited References (${refs.length})`}>
        {refs.length === 0 ? (
          <EmptyState
            title="No IDS references recorded yet"
            description="Promote candidates from the Air-Gapped Search Sandbox or add a bibliographic citation above."
          />
        ) : (
          <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="IDS references table">
            <table className="ps-table">
              <thead>
                <tr>
                  <th>Citation</th>
                  <th>Kind</th>
                  <th>Title</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {refs.map((r, i) => (
                  <tr key={r.referenceId ?? i}>
                    <td className="ps-mono"><strong>{r.publicationNumber ?? r.normalizedPublicationNumber ?? "—"}</strong></td>
                    <td><Badge>{r.framingCitation ?? "37 CFR §1.97(h)"}</Badge></td>
                    <td>{r.title ?? "—"}</td>
                    <td><Badge tone="ok">{r.promotionMode ?? "promoted"}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {counterparts.length > 0 && (
        <Card title={`India Form 3 Foreign Counterparts (${counterparts.length})`}>
          <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Foreign counterparts table">
            <table className="ps-table">
              <thead>
                <tr>
                  <th>Country</th>
                  <th>Application Number</th>
                  <th>Filing Date</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {counterparts.map((c, i) => (
                  <tr key={c.counterpartId ?? i}>
                    <td><Badge tone="info">{c.countryCode}</Badge></td>
                    <td className="ps-mono">{c.applicationNumber}</td>
                    <td>{formatShortDate(c.filingDate)}</td>
                    <td><Badge>{c.status ?? "pending"}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
