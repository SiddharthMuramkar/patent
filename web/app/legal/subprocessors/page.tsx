import type { Metadata } from "next";
import { complianceBootstrapDocuments } from "../../../src/compliance-bootstrap";
import { LegalShell } from "../../components/LegalShell";

export const metadata: Metadata = {
  title: "Subprocessor List · Patent Studio",
  description: "Versioned Phase 1 subprocessor list with US-only hosting and ZDR inference.",
};

export default function SubprocessorsPage() {
  const document = complianceBootstrapDocuments.subprocessors;
  return (
    <LegalShell active="subprocessors" title={document.title} summary={document.summary}>
      {document.sections.map((section) => (
        <section key={section.heading}>
          <h2 className="ps-h2">{section.heading}</h2>
          <p>{section.body}</p>
        </section>
      ))}
      <section>
        <h2 className="ps-h2">Authorized Subprocessors</h2>
        <div className="ps-table-wrap" tabIndex={0} role="region" aria-label="Authorized subprocessors">
          <table className="ps-table">
            <thead>
              <tr>
                <th>Subprocessor</th>
                <th>Purpose</th>
                <th>Region</th>
              </tr>
            </thead>
            <tbody>
              {(document.subprocessors ?? []).map((entry) => (
                <tr key={entry.name}>
                  <td><strong>{entry.name}</strong></td>
                  <td>{entry.purpose}</td>
                  <td><span className="ps-badge">{entry.region}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </LegalShell>
  );
}
