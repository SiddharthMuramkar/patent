import Link from "next/link";
import type { ReactNode } from "react";
import { complianceBootstrapVersion } from "../../src/compliance-bootstrap";
import { getRuntimeStatus } from "../../src/matter-workflows";
import { AppShell } from "./AppShell";

const legalDocs = [
  { key: "privacy", href: "/legal/privacy", label: "Privacy Policy" },
  { key: "terms", href: "/legal/terms", label: "Terms of Service & UPL" },
  { key: "dpa", href: "/legal/dpa", label: "Data Processing Addendum" },
  { key: "security", href: "/legal/security", label: "US ZDR & Security Note" },
  { key: "subprocessors", href: "/legal/subprocessors", label: "Subprocessor List" },
] as const;

export type LegalDocKey = (typeof legalDocs)[number]["key"];

export function LegalShell({
  active,
  title,
  summary,
  effectiveDate = "2026-01-01",
  children,
}: {
  active: LegalDocKey;
  title: string;
  summary: string;
  effectiveDate?: string;
  children: ReactNode;
}) {
  const runtime = getRuntimeStatus();
  return (
    <AppShell runtime={runtime}>
      <div className="ps-legal-layout">
        <aside className="ps-legal-sidebar" aria-label="Legal documentation">
          <p className="ps-kicker" style={{ paddingInline: "0.65rem", marginBottom: "0.2rem" }}>
            Legal & Compliance
          </p>
          {legalDocs.map((doc) => (
            <Link
              key={doc.key}
              href={doc.href}
              aria-current={doc.key === active ? "page" : undefined}
            >
              {doc.label}
            </Link>
          ))}
          <hr style={{ border: 0, borderTop: "1px solid var(--rule)", margin: "0.45rem 0" }} />
          <Link href="/compliance">Compliance Center</Link>
          <Link href="/workspace">Open Workspace</Link>
        </aside>

        <article className="ps-legal-article">
          <header className="ps-stack-sm">
            <div className="ps-row">
              <span className="ps-badge ps-badge-zdr">Version {complianceBootstrapVersion}</span>
              <span className="ps-badge">Effective {effectiveDate}</span>
            </div>
            <h1 className="ps-h1">{title}</h1>
            <p className="ps-lead">{summary}</p>
          </header>

          {children}

          <section>
            <h2 className="ps-h3">Questions & Privacy / Security Contact</h2>
            <p>
              For legal, privacy, DPA, or security inquiries, email{" "}
              <a href="mailto:contact@patentxts.online">contact@patentxts.online</a>. Never include confidential
              invention disclosures in unencrypted email.
            </p>
          </section>
        </article>
      </div>
    </AppShell>
  );
}
