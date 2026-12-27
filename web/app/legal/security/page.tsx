import type { Metadata } from "next";
import {
  complianceBootstrapDocuments,
  complianceBootstrapVersion,
  securityContactEmail,
} from "../../../src/compliance-bootstrap";

export const metadata: Metadata = {
  title: "US-only ZDR and Security Note · Patent Studio",
  description: "Phase 1 US-only residency, US Audited ZDR verification, content-free telemetry and security contact.",
};

export default function SecurityPage() {
  const document = complianceBootstrapDocuments.security;
  return (
    <main>
      <article>
        <p>Version {complianceBootstrapVersion} · effective 2026-01-01</p>
        <h1>{document.title}</h1>
        <p>{document.summary}</p>
        {document.sections.map((section) => (
          <section key={section.heading}>
            <h2>{section.heading}</h2>
            <p>{section.body}</p>
          </section>
        ))}
        <section id="contact">
          <h2>Security contact</h2>
          <p>
            Report suspected vulnerabilities or data incidents to <a href={`mailto:${securityContactEmail}`}>{securityContactEmail}</a>.
            Do not include customer invention content in reports.
          </p>
        </section>
      </article>
    </main>
  );
}
