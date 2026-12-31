import type { Metadata } from "next";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Pre-Intake Compliance Gate · Patent Studio",
  robots: { index: false, follow: false },
};

const checklist = [
  {
    title: "Inventor residence & domicile",
    detail: "Declare each inventor's factual country of residence and domicile. Citizenship and employer headquarters are never inferred.",
  },
  {
    title: "Conception and reduction-to-practice loci",
    detail: "Capture every country/locus, including split conception and reduction-to-practice loci.",
  },
  {
    title: "Separate legal applicants & entity proofs",
    detail: "List each applicant separately. India defaults to Tier 2 Others and the US defaults to Large until valid Form 28/Startup/Small/Educational or USPTO Small/Micro evidence is recorded.",
  },
  {
    title: "Public disclosures, offers for sale & public use",
    detail: "Answer each disclosure question explicitly; dates and jurisdictions are recorded for priority review.",
  },
  {
    title: "Intended jurisdictions, target dates & FFL sequence",
    detail: "Pin an explicit India §39 / US §184 sequence. Form 25 (21-day disposal), India-first + 6-week wait, 37 CFR 5.12/5.13 or 6-month wait clear only on evidence/attestation, never automatically.",
  },
];

export default async function MatterComplianceGatePage({ params }: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await params;
  return (
    <main>
      <p>Mandatory Step One · Declaration-based gate · Zero prior-art search in Phase 1</p>
      <h1>Pre-Intake Compliance Gate</h1>
      <p>
        Matter <code>{matterId}</code> stays fail-closed: fact entry and the synthetic sandbox remain available, while
        LLM calls, search APIs, package generation, and export are blocked until every required fact and FFL gate is
        cleared with explicit evidence or human attestation.
      </p>
      <ul>
        {checklist.map((item) => (
          <li key={item.title}>
            <h2>{item.title}</h2>
            <p>{item.detail}</p>
          </li>
        ))}
      </ul>
      <section aria-labelledby="gate-api">
        <h2 id="gate-api">Gate API</h2>
        <p>
          Read state: <code>GET /api/tenancy/matters/{matterId}/compliance</code>
        </p>
        <p>
          Submit declarations, pin an FFL sequence, record FFL evidence, record entity proofs, and revalidate before
          fee-bearing artifacts via <code>POST /api/tenancy/matters/{matterId}/compliance</code> with an{" "}
          <code>action</code> field.
        </p>
      </section>
      <a href="/workspace">Back to workspace</a>
    </main>
  );
}
