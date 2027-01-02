import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { getRuntimeStatus } from "../../../../src/matter-workflows";
import { signInPath } from "../../../../src/studio-paths";
import { MatterShell } from "../../../components/MatterShell";
import { readStudioSession } from "../../../studio-session";
import { loadAuthenticatedMatter } from "../../matter-loader";
import { WordAddinStage } from "./word-stage";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Microsoft Word Add-in Hub · Patent Studio",
  robots: { index: false, follow: false },
};

export default async function MatterWordPage({ params }: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await params;
  const session = await readStudioSession();
  if (session.state !== "authenticated") redirect(signInPath());
  const matter = await loadAuthenticatedMatter(session.user, matterId);
  if (!matter) notFound();
  return (
    <MatterShell matterId={matter.matterId} matterTitle={matter.title} isSample={matter.isSample} active="word" user={session.user} runtime={getRuntimeStatus()}>
      <WordAddinStage matterId={matter.matterId} />
    </MatterShell>
  );
}
