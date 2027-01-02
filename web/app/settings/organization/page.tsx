import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getRuntimeStatus } from "../../../src/matter-workflows";
import { signInPath } from "../../../src/studio-paths";
import { AppShell } from "../../components/AppShell";
import { readStudioSession } from "../../studio-session";
import { OrgSettingsClient } from "./org-settings";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Organization & Enterprise Governance · Patent Studio",
  robots: { index: false, follow: false },
};

export default async function OrgSettingsPage() {
  const session = await readStudioSession();
  if (session.state !== "authenticated") redirect(signInPath());
  return (
    <AppShell user={session.user} runtime={getRuntimeStatus()}>
      <OrgSettingsClient />
    </AppShell>
  );
}
