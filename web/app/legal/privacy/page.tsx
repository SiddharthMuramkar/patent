import type { Metadata } from "next";
import { complianceBootstrapDocuments } from "../../../src/compliance-bootstrap";
import { LegalShell } from "../../components/LegalShell";

export const metadata: Metadata = {
  title: "Privacy Policy · Patent Studio",
  description: "Phase 1 Privacy Policy: US-only processing and Zero Data Retention model routing.",
};

export default function PrivacyPage() {
  const document = complianceBootstrapDocuments.privacy;
  return (
    <LegalShell active="privacy" title={document.title} summary={document.summary}>
      {document.sections.map((section) => (
        <section key={section.heading}>
          <h2 className="ps-h2">{section.heading}</h2>
          <p>{section.body}</p>
        </section>
      ))}
    </LegalShell>
  );
}
