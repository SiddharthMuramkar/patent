import type { Metadata } from "next";
import { complianceBootstrapDocuments, complianceBootstrapVersion } from "../../../src/compliance-bootstrap";

export const metadata: Metadata = {
  title: "Privacy Policy · Patent Studio",
  description: "Phase 1 Privacy Policy: US-only processing and Zero Data Retention model routing.",
};

export default function PrivacyPage() {
  const document = complianceBootstrapDocuments.privacy;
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
      </article>
    </main>
  );
}
