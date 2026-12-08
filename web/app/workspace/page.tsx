import type { Metadata } from "next";
import { liveDraftRequestKiB, readDraftProfile } from "../../src/draft-profile";
import { trackingJob } from "../../src/studio-paths";
import { Pilot } from "../pilot";
import { StudioGate, StudioShell } from "../studio-shell";
import { readStudioSession } from "../studio-session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Workspace · Patent Studio" };

export default async function WorkspacePage({ searchParams }: { searchParams: Promise<{ job?: string | string[] }> }) {
  const session = await readStudioSession();
  const job = trackingJob((await searchParams).job);
  if (session.state !== "owner") return <StudioGate state={session.state} job={job} />;
  return (
    <StudioShell active="workspace">
      <Pilot projectId={session.config.projectId} initialJobId={job}
        liveRequestKiB={readDraftProfile() === "live-synthetic" ? liveDraftRequestKiB : undefined} />
    </StudioShell>
  );
}
