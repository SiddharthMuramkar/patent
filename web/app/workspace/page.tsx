import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { liveDraftRequestKiB, readDraftProfile } from "../../src/draft-profile";
import { getRuntimeStatus } from "../../src/matter-workflows";
import { signInPath, trackingJob } from "../../src/studio-paths";
import { AppShell } from "../components/AppShell";
import { StudioGate } from "../studio-shell";
import { readStudioSession } from "../studio-session";
import { WorkspaceDashboard } from "./workspace-dashboard";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Matters Dashboard · Patent Studio",
  robots: { index: false, follow: false },
};

export default async function WorkspacePage({
  searchParams,
}: {
  searchParams: Promise<{ job?: string | string[]; tab?: string | string[] }>;
}) {
  const session = await readStudioSession();
  const params = await searchParams;
  const job = trackingJob(params.job);
  if (session.state === "signed-out") {
    redirect(signInPath(job));
  }
  if (session.state !== "authenticated") {
    return <StudioGate state={session.state} job={job} />;
  }
  const runtime = getRuntimeStatus();
  const defaultTab = job || params.tab === "sandbox" ? "sandbox" : "matters";

  return (
    <AppShell user={session.user} runtime={runtime}>
      <WorkspaceDashboard
        projectId={session.projectId}
        initialJobId={job}
        liveRequestKiB={readDraftProfile() === "live-synthetic" ? liveDraftRequestKiB : undefined}
        defaultTab={defaultTab}
        showReferences={session.isOwner}
      />
    </AppShell>
  );
}
