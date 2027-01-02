"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader, formatShortDate } from "../../../components/ui";

type DocketPayload = {
  matterId: string;
  icsUrl: string;
  families: Array<{ family_id: string; family_ref: string; created_at: string }>;
  applications: Array<{ application_id: string; family_id: string; office: string; application_number: string; application_type: string; filing_date: string | null; status: string }>;
  events: Array<{ event_id: string; event_type: string; source: string; verification_state: string; recorded_at: string }>;
  deadlines: Array<{ deadline_instance_id: string; rule_key: string; office: string; due_date: string | null; status: string; citation: string }>;
  reminders: Array<{ reminder_id: string; label_code: string; remind_at: string; status: string }>;
  incidents: Array<{ incident_id: string; jurisdiction: string; reason: string; resolved: boolean }>;
};

export function MatterDocketStage({ matterId, isSample }: { matterId: string; isSample: boolean }) {
  const [data, setData] = useState<DocketPayload | null>(null);
  const [familyRef, setFamilyRef] = useState(isSample ? "SAMPLE-FAMILY" : "");
  const [selectedFamilyId, setSelectedFamilyId] = useState("");
  const [selectedAppId, setSelectedAppId] = useState("");
  const [office, setOffice] = useState("US");
  const [appNumber, setAppNumber] = useState(isSample ? "19/123,456" : "");
  const [appType, setAppType] = useState("utility");
  const [filingDate, setFilingDate] = useState(() => isSample ? new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) : "");
  const [eventType, setEventType] = useState("filing");
  const [eventDate, setEventDate] = useState(() => isSample ? new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) : "");
  const [receiptRef, setReceiptRef] = useState(isSample ? "SAMPLE-FILING-RECEIPT" : "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/docket`);
      if (!res.ok) throw new Error("Unable to load this matter's docket.");
      const payload = (await res.json()) as DocketPayload;
      setData(payload);
      if (payload.families[0]?.family_id) {
        setSelectedFamilyId((prev) => prev || payload.families[0].family_id);
      }
      if (payload.applications[0]?.application_id) {
        setSelectedAppId((prev) => prev || payload.applications[0].application_id);
      }
    } catch (error) {
      setNotice({ tone: "error", text: error instanceof Error ? error.message : "Unable to load this docket." });
    }
  }, [matterId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function postDocket(body: Record<string, unknown>, okMsg: string) {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/tenancy/matters/${matterId}/docket`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.message || json.error || "Docketing action failed.");
      setNotice({ tone: "ok", text: okMsg });
      await load();
    } catch (error) {
      setNotice({ tone: "error", text: error instanceof Error ? error.message : "Docketing action failed." });
    } finally { setBusy(false); }
  }

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Matter Docketing · Statutory Deadlines & Event Ledger"
        title={
          <>
            Patent families <em>& statutory deadlines.</em>
          </>
        }
        lead="Track applications, immutable office events, statutory deadlines, internal reminders, and missed-deadline remediation checklists. Export zero-content .ics calendars safely."
        actions={
          <a href={`/api/docket/ics?matterId=${matterId}`} className="ps-btn ps-btn-primary" download>
            ↓ Export Content-Free .ics Calendar
          </a>
        }
      />

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      <div className="ps-grid-2">
        <Card title="1. Create Patent Family" subtitle="Group related priority, PCT, and national-phase applications.">
          <div className="ps-row">
            <label className="ps-field" style={{ flex: "1 1 12rem" }}>
              <span className="ps-label">Family Reference</span>
              <input className="ps-input" value={familyRef} onChange={(e) => setFamilyRef(e.target.value)} />
            </label>
            <button
              type="button"
              className="ps-btn ps-btn-primary"
              style={{ alignSelf: "end" }}
              disabled={busy || !familyRef.trim()}
              onClick={() => postDocket({ action: "create_family", familyRef }, `Created patent family ${familyRef}.`)}
            >
              Create Family
            </button>
          </div>
        </Card>

        <Card title="2. Register Application" subtitle="Arms deterministic US/IN/PCT statutory deadlines from filing and office events.">
          <div className="ps-grid-2">
            <label className="ps-field">
              <span className="ps-label">Family</span>
              <select className="ps-select" value={selectedFamilyId} onChange={(e) => setSelectedFamilyId(e.target.value)}>
                <option value="">Select family…</option>
                {(data?.families ?? []).map((f) => (
                  <option key={f.family_id} value={f.family_id}>
                    {f.family_ref}
                  </option>
                ))}
              </select>
            </label>
            <label className="ps-field">
              <span className="ps-label">Office</span>
              <select className="ps-select" value={office} onChange={(e) => setOffice(e.target.value)}>
                <option value="US">US — USPTO</option>
                <option value="IN">IN — IP India</option>
                <option value="PCT">PCT — WIPO</option>
                <option value="EP">EP — EPO</option>
              </select>
            </label>
            <label className="ps-field">
              <span className="ps-label">Application Number</span>
              <input className="ps-input" value={appNumber} onChange={(e) => setAppNumber(e.target.value)} />
            </label>
            <label className="ps-field">
              <span className="ps-label">Filing Date</span>
              <input type="date" className="ps-input" value={filingDate} onChange={(e) => setFilingDate(e.target.value)} />
            </label>
          </div>
          <div className="ps-row">
            <select
              className="ps-select"
              style={{ maxWidth: "12rem" }}
              aria-label="Application type"
              value={appType}
              onChange={(e) => setAppType(e.target.value)}
            >
              <option value="utility">Utility</option>
              <option value="provisional">Provisional</option>
              <option value="pct">PCT</option>
              <option value="national_phase">National Phase</option>
            </select>
            <button
              type="button"
              className="ps-btn ps-btn-primary"
              disabled={busy || !selectedFamilyId || !appNumber.trim() || !filingDate}
              onClick={() =>
                postDocket(
                  {
                    action: "create_application",
                    familyId: selectedFamilyId,
                    office,
                    applicationNumber: appNumber,
                    applicationType: appType,
                    filingDate,
                  },
                  `Registered ${office} application ${appNumber}.`,
                )
              }
            >
              Register Application
            </button>
          </div>
        </Card>
      </div>

      <Card
        title="3. Record Office Event (Arm Statutory Deadlines)"
        subtitle="Record an immutable filing receipt, office action, FER, notice of allowance, or grant event to compute deterministic rule-pack deadlines."
      >
        <div className="ps-grid-3">
          <label className="ps-field">
            <span className="ps-label">Application</span>
            <select className="ps-select" value={selectedAppId} onChange={(e) => setSelectedAppId(e.target.value)}>
              <option value="">Select application…</option>
              {(data?.applications ?? []).map((a) => (
                <option key={a.application_id} value={a.application_id}>
                  [{a.office}] {a.application_number} ({a.application_type})
                </option>
              ))}
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">Office Event Type</span>
            <select className="ps-select" value={eventType} onChange={(e) => setEventType(e.target.value)}>
              <option value="filing">Filing Receipt (filing)</option>
              <option value="office_action">Office Action Mailed (office_action)</option>
              <option value="fer_issued">India FER Issued (fer_issued)</option>
              <option value="notice_of_allowance">Notice of Allowance (notice_of_allowance)</option>
              <option value="patent_grant">Patent Grant (patent_grant)</option>
            </select>
          </label>
          <label className="ps-field">
            <span className="ps-label">Event / Mail Date</span>
            <input type="date" className="ps-input" value={eventDate} onChange={(e) => setEventDate(e.target.value)} />
          </label>
        </div>
        <div className="ps-row">
          <label className="ps-field" style={{ flex: "1 1 18rem" }}>
            <span className="ps-label">Official Receipt Reference (hashed to SHA-256)</span>
            <input className="ps-input" value={receiptRef} onChange={(e) => setReceiptRef(e.target.value)} />
          </label>
          <button
            type="button"
            className="ps-btn ps-btn-primary"
            style={{ alignSelf: "end" }}
            disabled={busy || !selectedAppId || !receiptRef.trim() || !eventDate}
            onClick={() =>
              postDocket(
                {
                  action: "record_event",
                  applicationId: selectedAppId,
                  eventType,
                  eventDate,
                  ...(eventType === "filing" ? { filingDate: eventDate } : {}),
                  ...(eventType === "patent_grant" ? { grantDate: eventDate } : {}),
                  receiptContent: receiptRef.trim(),
                },
                `Recorded '${eventType}' event and armed matching statutory deadlines.`,
              )
            }
          >
            Record Event & Arm Deadlines
          </button>
        </div>
      </Card>

      <Card title={`Statutory Deadlines (${data?.deadlines.length ?? 0})`}>
        {(data?.deadlines.length ?? 0) === 0 ? (
          <EmptyState
            title="No statutory deadlines armed yet"
            description="Create a patent family and register an application above, then record filing or office-action events to arm rule-pack deadlines."
          />
        ) : (
          <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Matter statutory deadlines">
            <table className="ps-table">
              <thead>
                <tr>
                  <th>Office / Rule</th>
                  <th>Due Date</th>
                  <th>Status</th>
                  <th>Citation</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {data!.deadlines.map((d) => (
                  <tr key={d.deadline_instance_id}>
                    <td>
                      <Badge tone="info">{d.office}</Badge> <span className="ps-mono">{d.rule_key}</span>
                    </td>
                    <td><strong>{formatShortDate(d.due_date)}</strong></td>
                    <td>
                      <Badge tone={d.status === "satisfied" ? "ok" : d.status === "overdue" || d.status === "missed" ? "error" : "warn"}>
                        {d.status}
                      </Badge>
                    </td>
                    <td className="ps-small ps-muted">{d.citation}</td>
                    <td>
                      {d.status === "armed" && (
                        <button
                          type="button"
                          className="ps-btn ps-btn-sm"
                          disabled={busy}
                          onClick={() =>
                            postDocket(
                              { action: "satisfy_deadline", deadlineInstanceId: d.deadline_instance_id, reason: "Satisfied via matter docket" },
                              `Marked ${d.rule_key} satisfied.`,
                            )
                          }
                        >
                          Mark Satisfied
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
