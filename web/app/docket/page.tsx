import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getRuntimeStatus } from "../../src/matter-workflows";
import { signInPath } from "../../src/studio-paths";
import { AppShell } from "../components/AppShell";
import { readStudioSession } from "../studio-session";
import { GlobalDocketDashboard } from "./docket-dashboard";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Docket Dashboard · Patent Studio",
  robots: { index: false, follow: false },
};

export default async function GlobalDocketPage() {
  const session = await readStudioSession();
  if (session.state !== "authenticated") redirect(signInPath());
  return (
    <AppShell user={session.user} runtime={getRuntimeStatus()}>
      <GlobalDocketDashboard />
    </AppShell>
  );
}
