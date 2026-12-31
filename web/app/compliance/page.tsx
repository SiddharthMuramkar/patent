import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { signInPath } from "../../src/studio-paths";
import { policyKeys } from "../../src/tenancy";
import { StudioGate, StudioShell } from "../studio-shell";
import { readStudioSession } from "../studio-session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Compliance onboarding · Patent Studio",
  robots: { index: false, follow: false },
};

const policyNotices = [
  {
    key: policyKeys.upl,
    heading: "UPL and no-privilege click-throughs",
    body: "US: 35 U.S.C. §33, 37 CFR §11.18(b), and ABA Formal Opinion 512. India: Patents Act §§129/132. Patent Studio provides drafting software tools only, never legal representation or automated filing.",
  },
  {
    key: policyKeys.modeB,
    heading: "Mode B DPA and ABA Formal Opinion 512 client authority",
    body: "Firms attest that client authority and informed consent for the AI processor are in place before any upload.",
  },
  {
    key: policyKeys.crossBorder,
    heading: "US-only cross-border processing disclosure",
    body: "Indian and EU residents must explicitly acknowledge that uploaded invention content is processed and stored in the United States only.",
  },
  {
    key: "verified_practitioner",
    heading: "Verified Practitioner authority",
    body: "Legal-risk soft-tier waivers, final materiality approvals, and legal/fact overrides require a jurisdiction-matched Verified Practitioner with stored public-register evidence and unexpired revalidation. Tenant owners and Mode A users are excluded.",
  },
  {
    key: "ethical_walls",
    heading: "Ethical walls and Break-Glass Sessions",
    body: "Restrictive RLS ethical-wall policies deny even Org Admins unless a reasoned, dual-approved, audited Break-Glass Session of at most four hours is active.",
  },
];

export default async function CompliancePage() {
  const session = await readStudioSession();
  if (session.state === "signed-out") redirect(signInPath());
  if (session.state !== "authenticated") return <StudioGate state={session.state} />;
  return (
    <StudioShell active="compliance" user={session.user}>
      <section aria-labelledby="compliance-title">
        <p>Dual-mode onboarding gates</p>
        <h1 id="compliance-title">Compliance &amp; UPL click-throughs</h1>
        <p>
          Every upload is gated by versioned, append-only policy acceptances. Complete the required notices for your
          tenancy before uploading invention material.
        </p>
        <ul>
          {policyNotices.map((notice) => (
            <li key={notice.key} data-policy={notice.key}>
              <h2>{notice.heading}</h2>
              <p>{notice.body}</p>
            </li>
          ))}
        </ul>
        <p>
          Policy acceptance endpoints: <code>/api/tenancy/compliance/upl</code>,{" "}
          <code>/api/tenancy/compliance/client-authority</code>, and{" "}
          <code>/api/tenancy/compliance/cross-border</code>.
        </p>
        <a href="/workspace">Back to drafting workspace</a>
      </section>
    </StudioShell>
  );
}
