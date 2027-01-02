"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Callout, Card, EmptyState, PageHeader, formatShortDateTime } from "../../../components/ui";

type WordOverview = {
  matterId: string;
  workingCopies: Array<{ working_copy_id: string; base_revision_id: string; edit_mode: string; created_at: string }>;
  sessions: Array<{ session_id: string; user_id: string; edit_mode: string; created_at: string }>;
  locks: Array<{ lock_id: string; anchor_tag: string; holder_user_id: string; expires_at: string }>;
  annotations: Array<{ annotation_id: string; anchor_tag: string; body: string; created_at: string }>;
};

export function WordAddinStage({ matterId }: { matterId: string }) {
  const [data, setData] = useState<WordOverview | null>(null);
  const [tokenInfo, setTokenInfo] = useState<{ token: string; expiresInSeconds: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/tenancy/matters/${matterId}/word-addin`);
    if (res.ok) setData((await res.json()) as WordOverview);
  }, [matterId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function mintToken() {
    setBusy(true);
    setNotice(null);
    const res = await fetch("/api/word-addin/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ matterId }),
    });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: json.error || "Could not mint Word Add-in bearer token." });
      return;
    }
    const mintedToken = typeof json.accessToken === "string" ? json.accessToken : (typeof json.token === "string" ? json.token : "");
    const ttl = Number(json.expiresIn ?? json.expiresInSeconds ?? 900);
    if (!mintedToken) {
      setNotice({ tone: "error", text: "Token endpoint returned an empty token." });
      return;
    }
    setTokenInfo({ token: mintedToken, expiresInSeconds: ttl });
    setNotice({ tone: "ok", text: "Minted short-lived (15-min) memory-only Word Add-in bearer token." });
  }

  async function issueWorkingCopy() {
    setBusy(true);
    setNotice(null);
    const res = await fetch(`/api/word-addin/matters/${matterId}/working-copies`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fromStudioDraft: true }),
    });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setNotice({ tone: "error", text: json.message || json.error || "Could not issue Word working copy." });
      return;
    }
    setNotice({ tone: "ok", text: "Issued anchored word_review.docx working copy from the Studio draft." });
    await load();
  }

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Microsoft Word Add-in · Primary Review Seam"
        title={
          <>
            Word Add-in <em>taskpane & working copies.</em>
          </>
        }
        lead="Download anchored review DOCX working copies, mint short-lived memory-only bearer tokens for the Office taskpane, and monitor active Word sessions, slot locks, and comment writebacks."
        actions={
          <div className="ps-row">
            <a href="/word-addin/manifest.xml" className="ps-btn" download>
              ↓ Download manifest.xml
            </a>
            <a href={`/word-addin/taskpane.html?matterId=${matterId}`} target="_blank" rel="noreferrer" className="ps-btn ps-btn-primary">
              Open Hosted Taskpane Preview ↗
            </a>
          </div>
        }
      />

      <Callout tone="warn" title="Microsoft 365 / OneDrive Non-ZDR Retention Disclosure">
        Opening documents in Microsoft 365, OneDrive, or Copilot can retain content outside Patent Studio’s US Audited
        ZDR boundary. Default downloads target local disk and carry a “REVIEW — NOT FOR FILING” watermark.
      </Callout>

      {notice && (
        <Callout tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </Callout>
      )}

      <div className="ps-grid-2">
        <Card
          title="1. Memory-Only Bearer Token (Max 15 min)"
          subtitle="Never persisted to localStorage or cookies; paste into the Word Add-in taskpane when prompted."
        >
          <div>
            <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={mintToken}>
              Mint Short-Lived Bearer Token
            </button>
          </div>
          {tokenInfo && (
            <div className="ps-callout ps-callout-ok">
              <strong>Token Ready (expires in {Math.round(tokenInfo.expiresInSeconds / 60)} min)</strong>
              <code style={{ wordBreak: "break-all", fontSize: "0.78rem" }}>{tokenInfo.token}</code>
            </div>
          )}
        </Card>

        <Card title="2. Host Requirements & Security Posture">
          <ul className="ps-small" style={{ margin: 0, paddingLeft: "1.2rem", display: "grid", gap: "0.35rem" }}>
            <li>Requires <strong>WordApi 1.6+</strong> (Windows WebView2, Mac, Word 2024 / M365 Current Channel, or Word Web).</li>
            <li>Hard-blocks Office 2019/2021, mobile/iPad, password-protected, IRM, `.docm` macros, and embedded OLE objects.</li>
            <li>Enforces strict `frame-ancestors` CSP under `/word-addin/*`.</li>
          </ul>
        </Card>
      </div>

      <Card
        title={`Working Copies (${data?.workingCopies.length ?? 0}) & Active Sessions (${data?.sessions.length ?? 0})`}
        action={
          <button type="button" className="ps-btn ps-btn-sm ps-btn-primary" disabled={busy} onClick={issueWorkingCopy}>
            Issue Working Copy from Studio Draft
          </button>
        }
      >
        {(data?.workingCopies.length ?? 0) === 0 ? (
          <EmptyState
            title="No Word working copies issued yet"
            description="Issue an anchored word_review.docx working copy directly from your Stage 4 grounded Studio draft."
            action={
              <button type="button" className="ps-btn ps-btn-primary" disabled={busy} onClick={issueWorkingCopy}>
                Issue Working Copy from Studio Draft
              </button>
            }
          />
        ) : (
          <div className="ps-stack-sm">
            {data!.workingCopies.map((wc) => (
              <div key={wc.working_copy_id} className="ps-card ps-card-tint" style={{ padding: "0.85rem" }}>
                <div className="ps-row-between">
                  <div>
                    <strong className="ps-mono">{wc.working_copy_id.slice(0, 8)}</strong>{" "}
                    <Badge tone="warn">REVIEW — NOT FOR FILING ({wc.edit_mode})</Badge>
                    <div className="ps-small ps-muted">Issued {formatShortDateTime(wc.created_at)}</div>
                  </div>
                  <a
                    href={`/api/word-addin/working-copies/${wc.working_copy_id}/document`}
                    className="ps-btn ps-btn-sm ps-btn-primary"
                    download
                  >
                    ↓ Download word_review.docx
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
