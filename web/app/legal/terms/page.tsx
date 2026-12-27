import type { Metadata } from "next";
import { complianceBootstrapDocuments, complianceBootstrapVersion } from "../../../src/compliance-bootstrap";

export const metadata: Metadata = {
  title: "Terms of Service · Patent Studio",
  description: "Phase 1 Terms of Service, UPL and no-privilege disclosures.",
};

export default function TermsPage() {
  const document = complianceBootstrapDocuments.terms;
  const upl = complianceBootstrapDocuments.upl;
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
        <section id="upl">
          <h2>{upl.title}</h2>
          {upl.sections.map((section) => (
            <section key={section.heading}>
              <h3>{section.heading}</h3>
              <p>{section.body}</p>
            </section>
          ))}
        </section>
      </article>
    </main>
  );
}
