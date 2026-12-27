import type { Metadata } from "next";
import { complianceBootstrapDocuments, complianceBootstrapVersion } from "../../../src/compliance-bootstrap";

export const metadata: Metadata = {
  title: "Subprocessor List · Patent Studio",
  description: "Versioned Phase 1 subprocessor list with US-only hosting and ZDR inference.",
};

export default function SubprocessorsPage() {
  const document = complianceBootstrapDocuments.subprocessors;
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
        <table>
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
                <td>{entry.name}</td>
                <td>{entry.purpose}</td>
                <td>{entry.region}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </article>
    </main>
  );
}
