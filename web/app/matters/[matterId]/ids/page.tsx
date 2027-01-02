import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { getRuntimeStatus } from "../../../../src/matter-workflows";
import { signInPath } from "../../../../src/studio-paths";
import { MatterShell } from "../../../components/MatterShell";
import { readStudioSession } from "../../../studio-session";
import { loadAuthenticatedMatter } from "../../matter-loader";
import { IdsStage } from "./ids-stage";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "IDS & Form 3 Ledger · Patent Studio",
  robots: { index: false, follow: false },
};

export default async function MatterIdsPage({ params }: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await params;
  const session = await readStudioSession();
  if (session.state !== "authenticated") redirect(signInPath());
  const matter = await loadAuthenticatedMatter(session.user, matterId);
  if (!matter) notFound();
  return (
    <MatterShell matterId={matter.matterId} matterTitle={matter.title} isSample={matter.isSample} active="ids" user={session.user} runtime={getRuntimeStatus()}>
      <IdsStage isSample={matter.isSample} matterId={matter.matterId} />
    </MatterShell>
  );
}
