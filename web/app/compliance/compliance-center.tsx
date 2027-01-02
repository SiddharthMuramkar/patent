"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, PageHeader, formatShortDateTime } from "../components/ui";

type PolicyItem = {
  policyKey: string;
  version: string;
  jurisdiction: string;
  title: string;
  summary: string;
  citations: string[];
};

type ProfileData = {
  tenantId: string;
  tenantKind: "personal" | "firm";
  orgRole: string | null;
  email: string;
  residenceJurisdiction: "US" | "IN" | "EU" | null;
  policyAcceptances: Array<{ policy_key: string; policy_version: string; jurisdiction: string; accepted_at: string }>;
  crossBorderDisclosures: Array<{ residence_jurisdiction: string; policy_version: string; accepted_at: string }>;
  clientAuthorityAttestations: Array<{ policy_version: string; created_at: string }>;
};

export function ComplianceCenter() {
  const [profile, setProfile] = useState<ProfileData | null>(null);
  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [releaseGate, setReleaseGate] = useState<Record<string, unknown> | null>(null);
  const [jurisdiction, setJurisdiction] = useState<"US" | "IN" | "EU">("US");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    const [pRes, polRes, gateRes] = await Promise.all([
      fetch("/api/tenancy/profile"),
      fetch("/api/tenancy/compliance/policies"),
      fetch("/api/release-gate"),
    ]);
    if (pRes.ok) {
      const p = (await pRes.json()) as ProfileData;
      setProfile(p);
      if (p.residenceJurisdiction) setJurisdiction(p.residenceJurisdiction);
    }
    if (polRes.ok) {
      const pol = (await polRes.json()) as PolicyItem[];
      setPolicies(Array.isArray(pol) ? pol : []);
    }
    if (gateRes.ok) {
      setReleaseGate((await gateRes.json()) as Record<string, unknown>);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveJurisdiction() {
    setBusy(true);
    setStatus(null);
    const res = await fetch("/api/tenancy/profile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ residenceJurisdiction: jurisdiction }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setStatus({ tone: "error", text: data.error || "Could not update jurisdiction." });
      return;
    }
    setStatus({ tone: "ok", text: `Updated residence jurisdiction to ${jurisdiction}.` });
    await load();
  }

  async function acceptUpl(version: string) {
    setBusy(true);
    setStatus(null);
    const res = await fetch("/api/tenancy/compliance/upl", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version, attestation: { acknowledged: true, source: "compliance_center" } }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setStatus({ tone: "error", text: data.error || "Could not accept UPL policy." });
      return;
    }
    setStatus({ tone: "ok", text: "Recorded UPL & No Legal Advice acknowledgment." });
    await load();
  }

  async function acceptCrossBorder(version: string) {
    setBusy(true);
    setStatus(null);
    const res = await fetch("/api/tenancy/compliance/cross-border", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setStatus({ tone: "error", text: data.error || "Could not record cross-border disclosure." });
      return;
    }
    setStatus({ tone: "ok", text: "Recorded US-only cross-border processing disclosure." });
    await load();
  }

  async function acceptClientAuthority(version: string) {
    setBusy(true);
    setStatus(null);
    const res = await fetch("/api/tenancy/compliance/client-authority", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        version,
        clientAuthorityWarranted: true,
        zdrInformedConsent: true,
        attestation: { source: "compliance_center" },
      }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setStatus({ tone: "error", text: data.error || "Could not record Mode B attestation." });
      return;
    }
    setStatus({ tone: "ok", text: "Recorded Mode B client authority & ABA 512 consent." });
    await load();
  }

  const resJ = profile?.residenceJurisdiction;
  const uplJ = resJ === "IN" ? "IN" : "US";
  const uplPolicy = policies.find((p) => p.policyKey === "upl_clickthrough" && p.jurisdiction === uplJ);
  const cbPolicy = resJ === "IN" || resJ === "EU"
    ? policies.find((p) => p.policyKey === "cross_border_us_only" && p.jurisdiction === resJ)
    : undefined;
  const caPolicy = profile?.tenantKind === "firm"
    ? policies.find((p) => p.policyKey === "mode_b_client_authority" && p.jurisdiction === "GLOBAL")
    : undefined;

  const uplAccepted = profile?.policyAcceptances.find(
    (a) => a.policy_key === "upl_clickthrough" && a.jurisdiction === uplJ,
  );
  const cbAccepted = resJ ? profile?.crossBorderDisclosures.find((d) => d.residence_jurisdiction === resJ) : undefined;
  const caAccepted = profile?.clientAuthorityAttestations[0];

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Compliance & Policy Center"
        title={
          <>
            Account compliance <em>& ZDR posture.</em>
          </>
        }
        lead="Manage your residence declaration, version-pinned UPL and cross-border acknowledgments, and review live US Audited ZDR release-gate readiness."
        actions={
          <Link href="/onboarding" className="ps-btn">
            Run Guided Setup
          </Link>
        }
      />

      {status && (
        <Callout tone={status.tone} role={status.tone === "error" ? "alert" : "status"}>
          {status.text}
        </Callout>
      )}

      <div className="ps-grid-2">
        <Card
          title="Residence Jurisdiction & Tenancy"
          subtitle="Applied to UPL notices, cross-border processing disclosures, and matter intake defaults."
          action={
            <Badge tone="zdr">
              {profile?.tenantKind === "firm" ? "Mode B · Firm" : "Mode A · Personal"}
            </Badge>
          }
        >
          <div className="ps-row">
            <label className="ps-field" style={{ flex: "1 1 12rem" }}>
              <span className="ps-label">Residence Jurisdiction</span>
              <select
                className="ps-select"
                value={jurisdiction}
                onChange={(e) => setJurisdiction(e.target.value as "US" | "IN" | "EU")}
              >
                <option value="US">United States (US)</option>
                <option value="IN">India (IN)</option>
                <option value="EU">European Union (EU)</option>
              </select>
            </label>
            <button
              type="button"
              className="ps-btn ps-btn-primary"
              style={{ alignSelf: "end" }}
              disabled={busy}
              onClick={saveJurisdiction}
            >
              Save Jurisdiction
            </button>
          </div>
          <p className="ps-small ps-muted">
            Current saved jurisdiction: <strong>{profile?.residenceJurisdiction ?? "Not declared yet"}</strong>.
            Matter-specific foreign-filing license checks (India §39 & US §184) are evaluated inside each matter’s Stage 1 Compliance Gate.
          </p>
        </Card>

        <Card
          title="Real-Data Unlock & ZDR Release Gate"
          subtitle="Fail-closed readiness check for live US Audited ZDR processing."
          action={
            releaseGate?.unlocked ? (
              <Badge tone="ok">Unlocked</Badge>
            ) : (
              <Badge tone="warn">Synthetic / Locked</Badge>
            )
          }
        >
          <p className="ps-small">
            {releaseGate
              ? releaseGate.unlocked
                ? "All live ZDR verification, compliance bootstrap, and eval stability prerequisites are green."
                : "Real-data production unlock stays fail-closed until live ZDR verification, compliance acceptances, and evaluation gates are recorded."
              : "Loading release gate posture…"}
          </p>
          <div className="ps-row">
            <Link href="/legal/security" className="ps-btn ps-btn-sm">
              US ZDR & Security Note
            </Link>
            <Link href="/settings/organization" className="ps-btn ps-btn-sm">
              Org Practitioners & Enterprise Gates
            </Link>
          </div>
        </Card>
      </div>

      <Card
        title="Mandatory Policy Acknowledgments"
        subtitle="Each acceptance records your user ID, policy version, statutory citations, and timestamp."
      >
        <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Mandatory policy acknowledgments">
          <table className="ps-table">
            <thead>
              <tr>
                <th>Policy</th>
                <th>Version</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <strong>{uplPolicy?.title ?? "UPL & No Legal Advice"}</strong>
                  <div className="ps-muted ps-small">{uplPolicy?.summary}</div>
                </td>
                <td className="ps-mono">{uplPolicy?.version ?? "—"}</td>
                <td>
                  {uplAccepted ? (
                    <Badge tone="ok">Accepted {formatShortDateTime(uplAccepted.accepted_at)}</Badge>
                  ) : (
                    <Badge tone="warn">Pending</Badge>
                  )}
                </td>
                <td>
                  {!uplAccepted && uplPolicy && resJ ? (
                    <button
                      type="button"
                      className="ps-btn ps-btn-sm ps-btn-primary"
                      disabled={busy}
                      onClick={() => acceptUpl(uplPolicy.version)}
                    >
                      Accept UPL
                    </button>
                  ) : !resJ ? (
                    <span className="ps-muted ps-small">Declare jurisdiction first</span>
                  ) : (
                    <span className="ps-muted ps-small">Current</span>
                  )}
                </td>
              </tr>

              {(resJ === "IN" || resJ === "EU") && (
                <tr>
                  <td>
                    <strong>{cbPolicy?.title ?? `Cross-Border US-Only Processing (${resJ})`}</strong>
                    <div className="ps-muted ps-small">{cbPolicy?.summary}</div>
                  </td>
                  <td className="ps-mono">{cbPolicy?.version ?? "—"}</td>
                  <td>
                    {cbAccepted ? (
                      <Badge tone="ok">Accepted {formatShortDateTime(cbAccepted.accepted_at)}</Badge>
                    ) : (
                      <Badge tone="warn">Pending</Badge>
                    )}
                  </td>
                  <td>
                    {!cbAccepted && cbPolicy ? (
                      <button
                        type="button"
                        className="ps-btn ps-btn-sm ps-btn-primary"
                        disabled={busy}
                        onClick={() => acceptCrossBorder(cbPolicy.version)}
                      >
                        Accept Disclosure
                      </button>
                    ) : (
                      <span className="ps-muted ps-small">Current</span>
                    )}
                  </td>
                </tr>
              )}

              {profile?.tenantKind === "firm" && (
                <tr>
                  <td>
                    <strong>{caPolicy?.title ?? "Mode B Client Authority & ABA 512 Consent"}</strong>
                    <div className="ps-muted ps-small">{caPolicy?.summary}</div>
                  </td>
                  <td className="ps-mono">{caPolicy?.version ?? "—"}</td>
                  <td>
                    {caAccepted ? (
                      <Badge tone="ok">Attested {formatShortDateTime(caAccepted.created_at)}</Badge>
                    ) : (
                      <Badge tone="warn">Pending</Badge>
                    )}
                  </td>
                  <td>
                    {!caAccepted && caPolicy ? (
                      <button
                        type="button"
                        className="ps-btn ps-btn-sm ps-btn-primary"
                        disabled={busy}
                        onClick={() => acceptClientAuthority(caPolicy.version)}
                      >
                        Attest Authority
                      </button>
                    ) : (
                      <span className="ps-muted ps-small">Current</span>
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Versioned Legal Documents" subtitle="Canonical public legal & security documentation.">
        <div className="ps-grid-auto">
          {[
            { href: "/legal/privacy", title: "Privacy Policy", desc: "US-only processing, zero model training, and retention windows." },
            { href: "/legal/terms", title: "Terms of Service & UPL", desc: "No legal advice, human review mandate, and signature boundaries." },
            { href: "/legal/dpa", title: "Data Processing Addendum", desc: "Processor commitments and ABA Formal Opinion 512 terms." },
            { href: "/legal/security", title: "US ZDR & Security Note", desc: "Split-key encryption, Audited ZDR verification, and incident contact." },
            { href: "/legal/subprocessors", title: "Subprocessor List", desc: "Authorized US-only infrastructure and inference subprocessors." },
          ].map((doc) => (
            <Link key={doc.href} href={doc.href} className="ps-card" style={{ textDecoration: "none", color: "inherit" }}>
              <div className="ps-card-body">
                <strong style={{ color: "var(--accent)" }}>{doc.title} →</strong>
                <span className="ps-muted ps-small">{doc.desc}</span>
              </div>
            </Link>
          ))}
        </div>
      </Card>
    </div>
  );
}
