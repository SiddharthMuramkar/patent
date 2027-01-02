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

export function GovernanceStage({ matterId }: { matterId: string }) {
  const [data, setData] = useState<GovernanceData | null>(null);
  const [holdReason, setHoldReason] = useState("Preservation notice received");
  const [wallUserId, setWallUserId] = useState("");
  const [wallReason, setWallReason] = useState("Conflict of interest screening");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/tenancy/matters/${matterId}/governance`);
    if (res.ok) setData((await res.json()) as GovernanceData);
  }, [matterId]);

  useEffect(() => {
    void load();
  }, [load]);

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
    setNotice({ tone: "ok", text: msg });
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
                  disabled={busy}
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
            <button
              type="button"
              className="ps-btn"
              disabled={busy || Boolean(activeHold)}
              onClick={() => runAction("request_delete", { reason: "Requested 7-day deletion grace" }, "Matter moved to 7-day deletion grace period.")}
            >
              Request 7-Day Deletion Grace
            </button>
          </div>
        </Card>
      </div>

      <div className="ps-grid-2">
        <Card title={`Matter Members (${data?.members.length ?? 0})`}>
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
        </Card>
      </div>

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
