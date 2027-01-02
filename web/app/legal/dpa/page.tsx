import type { Metadata } from "next";
import { complianceBootstrapDocuments } from "../../../src/compliance-bootstrap";
import { LegalShell } from "../../components/LegalShell";

export const metadata: Metadata = {
  title: "Data Processing Addendum · Patent Studio",
  description: "Phase 1 Data Processing Addendum and ABA Formal Opinion 512 terms.",
};

export default function DpaPage() {
  const document = complianceBootstrapDocuments.dpa;
  return (
    <LegalShell active="dpa" title={document.title} summary={document.summary}>
      {document.sections.map((section) => (
        <section key={section.heading}>
          <h2 className="ps-h2">{section.heading}</h2>
          <p>{section.body}</p>
        </section>
      ))}
    </LegalShell>
  );
}
