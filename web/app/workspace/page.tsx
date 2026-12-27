import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { liveDraftRequestKiB, readDraftProfile } from "../../src/draft-profile";
import { signInPath, trackingJob } from "../../src/studio-paths";
import { Pilot } from "../pilot";
import { StudioGate, StudioShell } from "../studio-shell";
import { readStudioSession } from "../studio-session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Workspace · Patent Studio",
  robots: { index: false, follow: false },
};

export default async function WorkspacePage({ searchParams }: { searchParams: Promise<{ job?: string | string[] }> }) {
  const session = await readStudioSession();
  const job = trackingJob((await searchParams).job);
  if (session.state === "signed-out") {
    redirect(signInPath(job));
  }
  if (session.state !== "authenticated") {
    return <StudioGate state={session.state} job={job} />;
  }
  return (
    <StudioShell active="workspace" user={session.user} showReferences={session.isOwner}>
      <Pilot projectId={session.projectId} initialJobId={job}
        liveRequestKiB={readDraftProfile() === "live-synthetic" ? liveDraftRequestKiB : undefined} />
    </StudioShell>
  );
}
