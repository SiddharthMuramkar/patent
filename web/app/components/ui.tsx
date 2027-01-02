"use client";

import type { ReactNode } from "react";

export type BadgeTone = "neutral" | "ok" | "warn" | "error" | "info" | "demo" | "zdr";

export function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: BadgeTone;
}) {
  const cls = tone === "neutral" ? "ps-badge" : `ps-badge ps-badge-${tone}`;
  return <span className={cls}>{children}</span>;
}

export function Callout({
  title,
  tone = "info",
  children,
  role,
}: {
  title?: string;
  tone?: "info" | "warn" | "error" | "ok";
  children: ReactNode;
  role?: "alert" | "status";
}) {
  return (
    <div className={`ps-callout ps-callout-${tone}`} role={role}>
      {title && <strong>{title}</strong>}
      <div>{children}</div>
    </div>
  );
}

export function Card({
  title,
  subtitle,
  action,
  tint = false,
  children,
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  action?: ReactNode;
  tint?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={tint ? "ps-card ps-card-tint" : "ps-card"}>
      {(title || action) && (
        <header className="ps-card-header">
          <div>
            {title && <h2 className="ps-h3">{title}</h2>}
            {subtitle && <p className="ps-muted ps-small">{subtitle}</p>}
          </div>
          {action && <div className="ps-row">{action}</div>}
        </header>
      )}
      <div className="ps-card-body">{children}</div>
    </section>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="ps-empty">
      <h3 className="ps-h3">{title}</h3>
      <p className="ps-muted ps-small" style={{ maxWidth: "46ch" }}>
        {description}
      </p>
      {action}
    </div>
  );
}

export function PageHeader({
  kicker,
  title,
  lead,
  actions,
}: {
  kicker?: string;
  title: ReactNode;
  lead?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="ps-page-header">
      <div>
        {kicker && <p className="ps-kicker">{kicker}</p>}
        <h1 className="ps-h1">{title}</h1>
        {lead && <p className="ps-lead">{lead}</p>}
      </div>
      {actions && <div className="ps-row">{actions}</div>}
    </header>
  );
}

export function formatShortDate(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function formatShortDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
