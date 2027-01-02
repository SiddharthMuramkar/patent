"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge, Card, EmptyState, PageHeader, formatShortDate } from "../components/ui";

type GlobalDocket = {
  icsUrl: string;
  applications: Array<{ application_id: string; matter_id: string; matter_title: string; office: string; application_number: string; status: string }>;
  deadlines: Array<{ deadline_instance_id: string; matter_id: string; matter_title: string; office: string; rule_key: string; due_date: string | null; status: string; citation: string }>;
  incidents: Array<{ incident_id: string; matter_id: string; jurisdiction: string; reason: string; resolved: boolean }>;
  notifications: Array<{ notification_id: string; bucket: string; alert_type: string; status: string; scheduled_for: string }>;
};

export function GlobalDocketDashboard() {
  const [data, setData] = useState<GlobalDocket | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/docket")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d) setData(d as GlobalDocket);
      })
      .finally(() => setLoading(false));
  }, []);

  const openIncidents = (data?.incidents ?? []).filter((i) => !i.resolved);

  return (
    <div className="ps-stack-lg">
      <PageHeader
        kicker="Cross-Matter Statutory Docketing"
        title={
          <>
            Portfolio <em>docket & deadlines.</em>
          </>
        }
        lead="Track every armed statutory deadline, application family, missed-deadline remediation incident, and zero-content calendar notification across all of your matters."
        actions={
          <a href="/api/docket/ics" className="ps-btn ps-btn-primary" download>
            ↓ Download All Deadlines (.ics)
          </a>
        }
      />

      <div className="ps-grid-3">
        <div className="ps-stat">
          <span className="ps-stat-label">Tracked Applications</span>
          <span className="ps-stat-value">{data?.applications.length ?? 0}</span>
        </div>
        <div className="ps-stat">
          <span className="ps-stat-label">Statutory Deadlines</span>
          <span className="ps-stat-value">{data?.deadlines.length ?? 0}</span>
        </div>
        <div className="ps-stat">
          <span className="ps-stat-label">Open Missed-Deadline Incidents</span>
          <span className="ps-stat-value">{openIncidents.length}</span>
        </div>
      </div>

      <Card title="Upcoming & Armed Statutory Deadlines" subtitle="Content-free .ics exports omit all confidential invention titles and claim language.">
        {loading ? (
          <p className="ps-muted">Loading portfolio docket…</p>
        ) : (data?.deadlines.length ?? 0) === 0 ? (
          <EmptyState
            title="No docketed deadlines across your matters yet"
            description="Open any matter's Docket tab to create a patent family, register an application, and arm statutory deadlines — or download an empty verified .ics calendar right now."
            action={
              <div className="ps-row">
                <Link href="/workspace" className="ps-btn ps-btn-primary">
                  Open Matters Dashboard →
                </Link>
                <a href="/api/docket/ics" className="ps-btn" download>
                  Download .ics Calendar
                </a>
              </div>
            }
          />
        ) : (
          <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Portfolio statutory deadlines">
            <table className="ps-table">
              <thead>
                <tr>
                  <th>Matter</th>
                  <th>Office / Rule</th>
                  <th>Due Date</th>
                  <th>Status</th>
                  <th>Citation</th>
                </tr>
              </thead>
              <tbody>
                {data!.deadlines.map((d) => (
                  <tr key={d.deadline_instance_id}>
                    <td>
                      <Link href={`/matters/${d.matter_id}/docket`}>
                        <strong>{d.matter_title}</strong>
                      </Link>
                    </td>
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
