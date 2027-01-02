"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, PageHeader, formatShortDateTime } from "../../../components/ui";

type GovernanceData = {
  matterId: string;
  tenantKind: "personal" | "firm";
  members: Array<{ member_id: string; user_id: string; role: string; is_external_guest: boolean; created_at: string }>;
  ethicalWalls: Array<{ block_id: string; blocked_user_id: string; reason: string; created_at: string }>;
  breakGlassSessions: Array<{ session_id: string; subject_user_id: string; reason: string; expires_at: string }>;
  litigationHolds: Array<{ hold_id: string; status: string; reason: string; activated_at: string; released_at: string | null }>;
  lifecycle: { status: string; deletion_grace_until?: string | null; crypto_erased_at?: string | null } | null;
  dekKeys: Array<{ key_version: number; status: string; created_at: string; rotated_at: string | null }>;
  auditEvents: Array<{ event_id: string; event_type: string; actor_user_id: string; created_at: string }>;
};

type InferenceAuthData = {
  provider: "vercel_gateway" | "openrouter" | null;
  canAuthorize: boolean;
  endpoint: string | null;
  authorizations: Array<{
    provider: string;
    verification_id: string | null;
    authorized_at: string;
    revoked_at: string | null;
  }>;
};

export function GovernanceStage({ matterId, isSample }: { matterId: string; isSample: boolean }) {
  const [data, setData] = useState<GovernanceData | null>(null);
  const [inferenceAuth, setInferenceAuth] = useState<InferenceAuthData | null>(null);
  const [inferenceAuthRestricted, setInferenceAuthRestricted] = useState(false);
  const [disclosureAuthorityChecked, setDisclosureAuthorityChecked] = useState(false);
  const [holdReason, setHoldReason] = useState(isSample ? "Sample preservation notice" : "");
  const [wallUserId, setWallUserId] = useState("");
  const [wallReason, setWallReason] = useState(isSample ? "Sample conflict screen" : "");
  const [memberUserId, setMemberUserId] = useState("");
  const [memberRole, setMemberRole] = useState<"practitioner_reviewer" | "inventor_attester" | "guest_reader">("practitioner_reviewer");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error" | "info"; text: string } | null>(null);

  const load = useCallback(async () => {
    const [govRes, authRes] = await Promise.all([
      fetch(`/api/tenancy/matters/${matterId}/governance`),
      fetch(`/api/tenancy/matters/${matterId}/inference-authorization`),
    ]);
    if (govRes.ok) setData((await govRes.json()) as GovernanceData);
    if (authRes.ok) {
      setInferenceAuthRestricted(false);
      setInferenceAuth((await authRes.json()) as InferenceAuthData);
    } else if (authRes.status === 403) {
      setInferenceAuthRestricted(true);
      setInferenceAuth(null);
    }
  }, [matterId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function grantInferenceAuth() {
    if (!inferenceAuth?.provider || !inferenceAuth.endpoint) return;
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/tenancy/matters/${matterId}/inference-authorization`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "grant",
        provider: inferenceAuth.provider,
        endpoint: inferenceAuth.endpoint,
        disclosureAuthorityConfirmed: disclosureAuthorityChecked,
      }),
    });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: json.error || "Could not grant disclosure authorization." });
      return;
    }
    setDisclosureAuthorityChecked(false);
    setNotice({ tone: "ok", text: `Granted hosted inference disclosure authorization for ${inferenceAuth.provider}.` });
    await load();
  }

  async function revokeInferenceAuth(provider: string) {
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/tenancy/matters/${matterId}/inference-authorization`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "revoke", provider }),
    });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: json.error || "Could not revoke disclosure authorization." });
      return;
    }
    setNotice({ tone: "ok", text: `Revoked hosted inference disclosure authorization for ${provider}.` });
    await load();
  }

  async function runAction(action: string, extra: Record<string, unknown>, msg: string) {
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/tenancy/matters/${matterId}/governance`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, ...extra }),
    });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: json.error || "Governance operation failed." });
      return;
    }
    if (action === "release_hold" && json.requiresSecondApproval) {
      setNotice({
        tone: "info",
        text: "First Mode B release approval recorded. A second authorized firm approver must confirm before the Litigation Hold is lifted.",
      });
    } else {
      setNotice({ tone: "ok", text: msg });
    }
    await load();
  }

  async function addMember() {
    if (!memberUserId.trim()) return;
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/tenancy/matters/${matterId}/members`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: memberUserId.trim(), role: memberRole }),
    });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: json.error || "Could not add matter member." });
      return;
    }
    setMemberUserId("");
    setNotice({ tone: "ok", text: `Added ${memberUserId.trim()} as ${memberRole}.` });
    await load();
  }

  async function blockWall() {
    if (!wallUserId.trim()) return;
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/tenancy/matters/${matterId}/ethical-wall`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ blockedUserId: wallUserId.trim(), reason: wallReason.trim() || "Conflict screen" }),
    });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: json.error || "Could not add ethical wall block." });
      return;
    }
    setWallUserId("");
    setNotice({ tone: "ok", text: "Ethical wall block recorded and enforced by restrictive Postgres RLS." });
    await load();
  }

  const activeHold = (data?.litigationHolds ?? []).find((h) => h.status === "active" && !h.released_at);

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Matter Governance · Split-Key Crypto, Litigation Hold & Ethical Walls"
        title={
          <>
            Access control, holds <em>& crypto-erasure.</em>
          </>
        }
        lead="Manage matter members, restrictive ethical walls, immediate Litigation Holds (synced to the air-gapped search plane), explicit split-key DEK rotation, and 7-day deletion grace lifecycle."
      />

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      <div className="ps-grid-3">
        <div className="ps-stat">
          <span className="ps-stat-label">Litigation Hold</span>
          <div className="ps-row" style={{ marginTop: "0.2rem" }}>
            <Badge tone={activeHold ? "error" : "ok"}>{activeHold ? "ACTIVE — PURGE HALTED" : "No Active Hold"}</Badge>
          </div>
        </div>
        <div className="ps-stat">
          <span className="ps-stat-label">Matter Lifecycle</span>
          <span className="ps-stat-value" style={{ fontSize: "1.2rem" }}>{data?.lifecycle?.status ?? "active"}</span>
        </div>
        <div className="ps-stat">
          <span className="ps-stat-label">Split-Key DEK Versions</span>
          <span className="ps-stat-value">{data?.dekKeys?.length ?? 0}</span>
        </div>
      </div>

      <div className="ps-grid-2">
        <Card title="Litigation Hold" subtitle="Immediately halts retention purge, deletion, and crypto-erasure across web and search planes.">
          {data?.tenantKind === "firm" && <Callout title="Firm authorization required">Activating or releasing a hold requires an authorized firm administrator or verified practitioner. Release requires a second approver.</Callout>}
          {activeHold ? (
            <div className="ps-stack-sm">
              <Callout tone="error" title="Litigation Hold Active">
                {activeHold.reason} (activated {formatShortDateTime(activeHold.activated_at)})
              </Callout>
              <button
                type="button"
                className="ps-btn"
                disabled={busy}
                onClick={() =>
                  runAction("release_hold", { holdId: activeHold.hold_id, reason: "Hold formally lifted" }, "Litigation Hold released.")
                }
              >
                Release Litigation Hold
              </button>
            </div>
          ) : (
            <div className="ps-stack-sm">
              <label className="ps-field">
                <span className="ps-label">Preservation Hold Reason</span>
                <input className="ps-input" value={holdReason} onChange={(e) => setHoldReason(e.target.value)} />
              </label>
              <div>
                <button
                  type="button"
                  className="ps-btn ps-btn-danger"
                  disabled={busy || !holdReason.trim()}
                  onClick={() => runAction("activate_hold", { reason: holdReason }, "Litigation Hold activated immediately.")}
                >
                  Activate Litigation Hold
                </button>
              </div>
            </div>
          )}
        </Card>

        <Card title="Split-Key DEK Rotation & Deletion Grace" subtitle="Explicit audited manual key rotation (never automatic) and 7-day deletion grace.">
          <p className="ps-small ps-muted">
            Per-matter AES-256-GCM split-key custody ensures crypto-erasure defeats even restored Postgres snapshots.
          </p>
          <div className="ps-row">
            <button
              type="button"
              className="ps-btn ps-btn-primary"
              disabled={busy}
              onClick={() => runAction("rotate_dek", { reason: "Audited manual key rotation" }, "Split-key Matter DEK rotated cleanly.")}
            >
              Rotate Matter DEK
            </button>
            {data?.lifecycle?.status === "pending_deletion" ? (
              <button
                type="button"
                className="ps-btn"
                disabled={busy}
                onClick={() => runAction("cancel_deletion", {}, "Cancelled pending deletion — matter returned to active status.")}
              >
                Cancel Deletion Grace
              </button>
            ) : (
              <button
                type="button"
                className="ps-btn"
                disabled={busy || Boolean(activeHold)}
                onClick={() => runAction("request_deletion", { reason: "Requested 7-day deletion grace" }, "Matter moved to 7-day deletion grace period.")}
              >
                Request 7-Day Deletion Grace
              </button>
            )}
          </div>
        </Card>
      </div>

      <div className="ps-grid-2">
        <Card title={`Matter Members (${data?.members.length ?? 0})`}>
          {data?.tenantKind === "firm" && (
            <div className="ps-grid-2" style={{ marginBottom: "0.75rem" }}>
              <label className="ps-field">
                <span className="ps-label">Add Collaborator User ID</span>
                <input className="ps-input" placeholder="user_..." value={memberUserId} onChange={(e) => setMemberUserId(e.target.value)} />
              </label>
              <label className="ps-field">
                <span className="ps-label">Matter Role</span>
                <select className="ps-select" value={memberRole} onChange={(e) => setMemberRole(e.target.value as "practitioner_reviewer" | "inventor_attester" | "guest_reader")}>
                  <option value="practitioner_reviewer">practitioner_reviewer</option>
                  <option value="inventor_attester">inventor_attester</option>
                  <option value="guest_reader">viewer</option>
                </select>
              </label>
              <div>
                <button type="button" className="ps-btn ps-btn-sm" disabled={busy || !memberUserId.trim()} onClick={addMember}>
                  Add Matter Member
                </button>
              </div>
            </div>
          )}
          <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Matter members">
            <table className="ps-table">
              <thead>
                <tr>
                  <th>User ID</th>
                  <th>Role</th>
                  <th>Type</th>
                </tr>
              </thead>
              <tbody>
                {(data?.members ?? []).map((m) => (
                  <tr key={m.member_id}>
                    <td className="ps-mono ps-small">{m.user_id}</td>
                    <td><Badge tone="zdr">{m.role}</Badge></td>
                    <td>{m.is_external_guest ? "External Guest" : "Tenant Member"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>

        <Card title={`Ethical Wall Blocks (${data?.ethicalWalls.length ?? 0})`} subtitle="Restrictive Postgres RLS blocks screened users from reading or writing this matter.">
          <div className="ps-grid-2">
            <label className="ps-field">
              <span className="ps-label">User ID to Screen</span>
              <input className="ps-input" placeholder="user_..." value={wallUserId} onChange={(e) => setWallUserId(e.target.value)} />
            </label>
            <label className="ps-field">
              <span className="ps-label">Conflict Reason</span>
              <input className="ps-input" value={wallReason} onChange={(e) => setWallReason(e.target.value)} />
            </label>
          </div>
          <div>
            <button type="button" className="ps-btn ps-btn-sm" disabled={busy || !wallUserId.trim()} onClick={blockWall}>
              Enforce Ethical Wall
            </button>
          </div>
          {(data?.ethicalWalls.length ?? 0) > 0 && (
            <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Active ethical wall blocks" style={{ marginTop: "0.75rem" }}>
              <table className="ps-table">
                <thead>
                  <tr>
                    <th>Blocked User</th>
                    <th>Reason</th>
                    <th>Created</th>
                  </tr>
                </thead>
                <tbody>
                  {data!.ethicalWalls.map((w) => (
                    <tr key={w.block_id}>
                      <td className="ps-mono ps-small"><strong>{w.blocked_user_id}</strong></td>
                      <td className="ps-small">{w.reason}</td>
                      <td className="ps-small ps-muted">{formatShortDateTime(w.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <Card
        title="Hosted Inference Disclosure Authorization"
        subtitle="Explicit per-matter consent required before sending any content to a verified US Audited ZDR hosted provider."
      >
        {inferenceAuthRestricted ? (
          <Callout title="Matter owner required">
            Only the matter owner can grant or revoke hosted inference disclosure authorization for this matter.
          </Callout>
        ) : !inferenceAuth?.provider ? (
          <Callout tone="info" title="Local Synthetic Mode Active">
            No external hosted inference provider is configured for this runtime. All extraction, drafting, and verification run locally with zero external disclosure.
          </Callout>
        ) : (
          <div className="ps-stack-sm">
            <div className="ps-row-between">
              <div className="ps-small">
                <strong>Configured provider:</strong> <span className="ps-mono">{inferenceAuth.provider}</span>
                {inferenceAuth.endpoint ? (
                  <>
                    {" · "}
                    <strong>Verified endpoint:</strong> <span className="ps-mono">{inferenceAuth.endpoint}</span>
                  </>
                ) : (
                  <> · <span className="ps-muted">Route verification or release gate is currently closed.</span></>
                )}
              </div>
              <Badge tone={inferenceAuth.canAuthorize ? "zdr" : "warn"}>
                {inferenceAuth.canAuthorize ? "Verified Route Available" : "Gate Closed"}
              </Badge>
            </div>
            <label className="ps-row ps-small" style={{ gap: "0.5rem", alignItems: "flex-start" }}>
              <input
                type="checkbox"
                checked={disclosureAuthorityChecked}
                onChange={(e) => setDisclosureAuthorityChecked(e.target.checked)}
                disabled={busy || !inferenceAuth.canAuthorize}
              />
              <span>I confirm authority to disclose this matter to the verified hosted inference route.</span>
            </label>
            <div className="ps-row">
              <button
                type="button"
                className="ps-btn ps-btn-primary ps-btn-sm"
                disabled={busy || !inferenceAuth.canAuthorize || !disclosureAuthorityChecked}
                onClick={grantInferenceAuth}
              >
                Grant Disclosure Authorization
              </button>
            </div>
            {(inferenceAuth.authorizations?.length ?? 0) > 0 && (
              <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Hosted inference authorizations">
                <table className="ps-table">
                  <thead>
                    <tr>
                      <th>Provider</th>
                      <th>Status</th>
                      <th>Authorized</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {inferenceAuth.authorizations.map((a) => (
                      <tr key={a.provider}>
                        <td className="ps-mono ps-small">{a.provider}</td>
                        <td>
                          <Badge tone={a.revoked_at ? "warn" : "ok"}>{a.revoked_at ? "Revoked" : "Active"}</Badge>
                        </td>
                        <td className="ps-small">{formatShortDateTime(a.authorized_at)}</td>
                        <td>
                          {!a.revoked_at && (
                            <button
                              type="button"
                              className="ps-btn ps-btn-sm"
                              disabled={busy}
                              onClick={() => revokeInferenceAuth(a.provider)}
                            >
                              Revoke Authorization
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </Card>

      <Card title={`Recent Audit Trail (${data?.auditEvents.length ?? 0})`}>
        <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Matter audit events">
          <table className="ps-table">
            <thead>
              <tr>
                <th>Event</th>
                <th>Actor</th>
                <th>Timestamp</th>
              </tr>
            </thead>
            <tbody>
              {(data?.auditEvents ?? []).slice(0, 15).map((e) => (
                <tr key={e.event_id}>
                  <td className="ps-mono ps-small"><strong>{e.event_type}</strong></td>
                  <td className="ps-mono ps-small">{e.actor_user_id}</td>
                  <td className="ps-small">{formatShortDateTime(e.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
