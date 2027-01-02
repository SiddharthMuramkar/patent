import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getRuntimeStatus } from "../../src/matter-workflows";
import { signInPath } from "../../src/studio-paths";
import { AppShell } from "../components/AppShell";
import { readStudioSession } from "../studio-session";
import { OnboardingWizard } from "./onboarding-wizard";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Guided Setup · Patent Studio",
  description: "Configure your jurisdiction, review mandatory UPL and US-only disclosures, and create your first patent matter.",
};

export default async function OnboardingPage() {
  const session = await readStudioSession();
  if (session.state !== "authenticated") {
    redirect(signInPath());
  }
  const runtime = getRuntimeStatus();
  return (
    <AppShell user={session.user} runtime={runtime} narrow>
      <OnboardingWizard userEmail={session.user.email} />
    </AppShell>
  );
}
