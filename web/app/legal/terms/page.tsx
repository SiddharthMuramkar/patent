import type { Metadata } from "next";
import { complianceBootstrapDocuments } from "../../../src/compliance-bootstrap";
import { LegalShell } from "../../components/LegalShell";

export const metadata: Metadata = {
  title: "Terms of Service · Patent Studio",
  description: "Phase 1 Terms of Service, UPL and no-privilege disclosures.",
};

export default function TermsPage() {
  const document = complianceBootstrapDocuments.terms;
  const upl = complianceBootstrapDocuments.upl;
  return (
    <LegalShell active="terms" title={document.title} summary={document.summary}>
      {document.sections.map((section) => (
        <section key={section.heading}>
          <h2 className="ps-h2">{section.heading}</h2>
          <p>{section.body}</p>
        </section>
      ))}
      <section id="upl">
        <h2 className="ps-h2">{upl.title}</h2>
        <p className="ps-muted">{upl.summary}</p>
        <div className="ps-stack-sm">
          {upl.sections.map((section) => (
            <div key={section.heading} className="ps-stack-sm">
              <h3 className="ps-h3">{section.heading}</h3>
              <p>{section.body}</p>
            </div>
          ))}
        </div>
      </section>
    </LegalShell>
  );
}
