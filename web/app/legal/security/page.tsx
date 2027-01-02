import type { Metadata } from "next";
import {
  complianceBootstrapDocuments,
  securityContactEmail,
} from "../../../src/compliance-bootstrap";
import { LegalShell } from "../../components/LegalShell";

export const metadata: Metadata = {
  title: "US-only ZDR and Security Note · Patent Studio",
  description: "Phase 1 US-only residency, US Audited ZDR verification, content-free telemetry and security contact.",
};

export default function SecurityPage() {
  const document = complianceBootstrapDocuments.security;
  return (
    <LegalShell active="security" title={document.title} summary={document.summary}>
      {document.sections.map((section) => (
        <section key={section.heading}>
          <h2 className="ps-h2">{section.heading}</h2>
          <p>{section.body}</p>
        </section>
      ))}
      <section id="contact">
        <h2 className="ps-h2">Security contact</h2>
        <p>
          Report suspected vulnerabilities or data incidents to{" "}
          <a href={`mailto:${securityContactEmail}`}>{securityContactEmail}</a>. Do not include customer
          invention content in reports.
        </p>
      </section>
    </LegalShell>
  );
}
