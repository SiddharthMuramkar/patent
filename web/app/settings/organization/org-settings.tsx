"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, PageHeader, formatShortDate } from "../../components/ui";

type OrgGovernance = {
  tenantId: string;
  tenantKind: "personal" | "firm";
  orgRole: string | null;
  entitlement: { plan: string; config_version: string; status: string } | null;
  usageSummary: Array<{ kind: string; count: number; total_cost_usd: number; total_quantity: number }>;
  monthlyCeiling: { month_start: string; ceiling_usd: number; reason: string } | null;
  enterpriseFlags: string[];
  gates: { cer: Record<string, unknown> | null; flags: Record<string, { allowed?: boolean; code?: string; reason?: string }> };
  siemSubscriptions: Array<{ subscription_id: string; target_type: string; endpoint_url: string; enabled: boolean }>;
  kmsConfig: { cmk_arn: string; bucket: string; region: string; status: string; key_state: string } | null;
  privateLinkConfig: { provider: string; region: string; status: string } | null;
  practitioners: Array<{ verification_id: string; user_id: string; jurisdiction: string; registration_number: string; register_name: string; expires_at: string }>;
};

export function OrgSettingsClient() {
  const [data, setData] = useState<OrgGovernance | null>(null);
  const [ceilingUsd, setCeilingUsd] = useState("250");
  const [ceilingReason, setCeilingReason] = useState("Monthly drafting budget ceiling");
  const [siemUrl, setSiemUrl] = useState("https://siem.example.com/events");
  const [siemSecret, setSiemSecret] = useState("enterprise-siem-signing-secret-v1");
  const [practUserId, setPractUserId] = useState("");
  const [practJurisdiction, setPractJurisdiction] = useState<"US" | "IN">("US");
  const [practRegNum, setPractRegNum] = useState("84,219");
  const [practRegister, setPractRegister] = useState("USPTO OED Patent Practitioner Register");
  const [practSourceUrl, setPractSourceUrl] = useState("https://oedci.uspto.gov/OEDCI/practitionerSearchEntry");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/enterprise/governance");
    if (res.ok) {
      const payload = (await res.json()) as OrgGovernance;
      setData(payload);
      if (payload.monthlyCeiling?.ceiling_usd) {
        setCeilingUsd(String(payload.monthlyCeiling.ceiling_usd));
      }
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveCeiling() {
    setBusy(true);
    setNotice(null);
    const res = await fetch("/api/enterprise/governance", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "set_monthly_ceiling",
        ceilingUsd: Number(ceilingUsd),
        reason: ceilingReason,
      }),
    });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: json.error || "Could not update monthly spend ceiling." });
      return;
    }
    setNotice({ tone: "ok", text: `Updated monthly spend ceiling to $${ceilingUsd}.` });
    await load();
  }

  async function addSiem() {
    setBusy(true);
    setNotice(null);
    const res = await fetch("/api/enterprise/governance", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "create_siem_subscription",
        targetType: "webhook",
        endpointUrl: siemUrl.trim(),
        signingSecret: siemSecret.trim(),
      }),
    });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: json.error || "SIEM subscription rejected (check HTTPS SSRF guard or enterprise gate)." });
      return;
    }
    setNotice({ tone: "ok", text: "Created content-free SIEM CloudEvents webhook subscription." });
    await load();
  }

  async function registerPractitioner() {
    if (!practUserId.trim() || !practRegNum.trim()) {
      setNotice({ tone: "error", text: "Provide the practitioner user ID and official registration number." });
      return;
    }
    setBusy(true);
    setNotice(null);
    const checkedAt = new Date().toISOString();
    const digestInput = new TextEncoder().encode(
      `${practUserId.trim()}|${practJurisdiction}|${practRegNum.trim()}|${practSourceUrl.trim()}|${checkedAt}`,
    );
    const hashBuf = await window.crypto.subtle.digest("SHA-256", digestInput);
    const snapshotSha256 = Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const res = await fetch("/api/tenancy/practitioners", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userId: practUserId.trim(),
        jurisdiction: practJurisdiction,
        registrationNumber: practRegNum.trim(),
        registerName: practRegister.trim() || "Public Patent Practitioner Register",
        evidence: {
          sourceUrl: practSourceUrl.trim(),
          checkedAt,
          snapshotSha256,
        },
      }),
    });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: json.error || "Could not register practitioner verification." });
      return;
    }
    setPractUserId("");
    setNotice({ tone: "ok", text: `Registered ${practJurisdiction} practitioner verification (${practRegNum.trim()}).` });
    await load();
  }

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Organization, Billing & Enterprise Security"
        title={
          <>
            Plan entitlements <em>& enterprise gates.</em>
          </>
        }
        lead="Monitor plan metering and spend ceilings, inspect Verified Practitioners, review the 6 fail-closed Enterprise Compliance Evidence gates, and manage HTTPS-only SIEM CloudEvents targets."
      />

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      <div className="ps-grid-3">
        <div className="ps-stat">
          <span className="ps-stat-label">Active Plan</span>
          <span className="ps-stat-value" style={{ fontSize: "1.35rem" }}>
            {data?.entitlement?.plan ?? "solo_trial"}
          </span>
          <span className="ps-small ps-muted">
            {data?.tenantKind === "firm" ? "Mode B Firm" : "Mode A Personal"} · {data?.entitlement?.config_version ?? "v1"}
          </span>
        </div>
        <div className="ps-stat">
          <span className="ps-stat-label">Monthly Spend Ceiling</span>
          <span className="ps-stat-value">
            {data?.monthlyCeiling ? `$${data.monthlyCeiling.ceiling_usd.toFixed(2)}` : "Default"}
          </span>
        </div>
        <div className="ps-stat">
          <span className="ps-stat-label">Verified Practitioners</span>
          <span className="ps-stat-value">{data?.practitioners.length ?? 0}</span>
        </div>
      </div>

      <div className="ps-grid-2">
        <Card title="Monthly Spend Ceiling" subtitle="Hard spend limit enforced before LLM reservations.">
          <div className="ps-grid-2">
            <label className="ps-field">
              <span className="ps-label">Ceiling (USD)</span>
              <input
                type="number"
                min={1}
                max={100000}
                className="ps-input"
                value={ceilingUsd}
                onChange={(e) => setCeilingUsd(e.target.value)}
              />
            </label>
            <label className="ps-field">
              <span className="ps-label">Audit Reason</span>
              <input className="ps-input" value={ceilingReason} onChange={(e) => setCeilingReason(e.target.value)} />
            </label>
          </div>
          <div>
            <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={saveCeiling}>
              Save Spend Ceiling
            </button>
          </div>
        </Card>

        <Card title="SIEM CloudEvents Webhook (SSRF-Protected)" subtitle="Streams content-free CloudEvents 1.0 over HTTPS only (loopback/RFC1918/metadata blocked).">
          <label className="ps-field">
            <span className="ps-label">HTTPS Endpoint URL</span>
            <input className="ps-input" value={siemUrl} onChange={(e) => setSiemUrl(e.target.value)} />
          </label>
          <label className="ps-field">
            <span className="ps-label">HMAC Signing Secret (≥ 16 chars)</span>
            <input className="ps-input" type="password" value={siemSecret} onChange={(e) => setSiemSecret(e.target.value)} />
          </label>
          <div className="ps-row">
            <button type="button" className="ps-btn" disabled={busy} onClick={addSiem}>
              Add SIEM Subscription
            </button>
            <button
              type="button"
              className="ps-btn ps-btn-sm"
              onClick={() => setSiemUrl("http://169.254.169.254/latest/meta-data/")}
            >
              Test SSRF Block
            </button>
          </div>
        </Card>
      </div>

      <Card
        title="Enterprise Compliance Evidence Record (CER) & 6 Gate Flags"
        subtitle="Enterprise features remain fail-closed until verified SOC 2 / pentest / legal evidence is active."
      >
        <div className="ps-grid-3">
          {(data?.enterpriseFlags ?? []).map((flag) => {
            const state = data?.gates?.flags?.[flag];
            const allowed = Boolean(state?.allowed);
            return (
              <div key={flag} className="ps-card ps-card-tint" style={{ padding: "0.9rem" }}>
                <div className="ps-row-between">
                  <strong className="ps-mono ps-small">{flag}</strong>
                  <Badge tone={allowed ? "ok" : "warn"}>{allowed ? "Enabled" : "Gated"}</Badge>
                </div>
                <p className="ps-small ps-muted" style={{ marginTop: "0.3rem" }}>
                  {state?.reason ?? (allowed ? "Compliance evidence active." : "Requires active Enterprise CER & entitlement.")}
                </p>
              </div>
            );
          })}
        </div>
      </Card>

      <div className="ps-grid-2">
        <Card title="BYO AWS KMS / S3 SSE-KMS & Outbound PrivateLink">
          <p className="ps-small">
            <strong>BYO-KMS:</strong>{" "}
            {data?.kmsConfig ? `${data.kmsConfig.status} (${data.kmsConfig.region} · ${data.kmsConfig.key_state})` : "Platform Split-Key DEK (default)"}
          </p>
          <p className="ps-small">
            <strong>Outbound PrivateLink:</strong>{" "}
            {data?.privateLinkConfig ? `${data.privateLinkConfig.provider} (${data.privateLinkConfig.region})` : "Not configured"}
          </p>
        </Card>

        <Card title={`Verified Practitioners (${data?.practitioners.length ?? 0})`}>
          {data?.tenantKind === "firm" && (data.orgRole === "tenant_owner" || data.orgRole === "tenant_admin") && (
            <div className="ps-stack-sm" style={{ marginBottom: "0.85rem", paddingBottom: "0.85rem", borderBottom: "1px solid var(--rule)" }}>
              <div className="ps-grid-2">
                <label className="ps-field">
                  <span className="ps-label">Practitioner User ID</span>
                  <input className="ps-input" placeholder="user_..." value={practUserId} onChange={(e) => setPractUserId(e.target.value)} />
                </label>
                <label className="ps-field">
                  <span className="ps-label">Jurisdiction</span>
                  <select
                    className="ps-select"
                    value={practJurisdiction}
                    onChange={(e) => {
                      const jur = e.target.value as "US" | "IN";
                      setPractJurisdiction(jur);
                      setPractRegister(jur === "US" ? "USPTO OED Patent Practitioner Register" : "IP India Register of Patent Agents");
                      setPractSourceUrl(
                        jur === "US"
                          ? "https://oedci.uspto.gov/OEDCI/practitionerSearchEntry"
                          : "https://iprsearch.ipindia.gov.in/AgentRegister/",
                      );
                    }}
                  >
                    <option value="US">US — USPTO OED</option>
                    <option value="IN">IN — IP India Patent Agent</option>
                  </select>
                </label>
                <label className="ps-field">
                  <span className="ps-label">Registration #</span>
                  <input className="ps-input" value={practRegNum} onChange={(e) => setPractRegNum(e.target.value)} />
                </label>
                <label className="ps-field">
                  <span className="ps-label">Public Register URL</span>
                  <input className="ps-input" value={practSourceUrl} onChange={(e) => setPractSourceUrl(e.target.value)} />
                </label>
              </div>
              <div>
                <button type="button" className="ps-btn ps-btn-sm ps-btn-primary" disabled={busy || !practUserId.trim()} onClick={registerPractitioner}>
                  Register Verified Practitioner
                </button>
              </div>
            </div>
          )}
          {(data?.practitioners.length ?? 0) === 0 ? (
            <p className="ps-small ps-muted">
              No verified US USPTO or IP India registered patent practitioners linked yet. Verified practitioners unlock
              Mode B soft-tier legal waivers and docket authority actions.
            </p>
          ) : (
            <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Verified practitioners">
              <table className="ps-table">
                <thead>
                  <tr>
                    <th>Jurisdiction</th>
                    <th>Registration #</th>
                    <th>Expires</th>
                  </tr>
                </thead>
                <tbody>
                  {data!.practitioners.map((p) => (
                    <tr key={p.verification_id}>
                      <td><Badge tone="zdr">{p.jurisdiction}</Badge></td>
                      <td className="ps-mono">{p.registration_number}</td>
                      <td>{formatShortDate(p.expires_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
