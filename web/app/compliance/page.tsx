import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getRuntimeStatus } from "../../src/matter-workflows";
import { signInPath } from "../../src/studio-paths";
import { AppShell } from "../components/AppShell";
import { readStudioSession } from "../studio-session";
import { ComplianceCenter } from "./compliance-center";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Compliance & Policy Center · Patent Studio",
  description: "Manage jurisdiction declarations, mandatory compliance acknowledgments, ZDR verification posture, and legal documents.",
};

export default async function CompliancePage() {
  const session = await readStudioSession();
  if (session.state !== "authenticated") {
    redirect(signInPath());
  }
  const runtime = getRuntimeStatus();
  return (
    <AppShell user={session.user} runtime={runtime}>
      <ComplianceCenter />
    </AppShell>
  );
}
