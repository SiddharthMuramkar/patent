import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { getRuntimeStatus } from "../../../../src/matter-workflows";
import { signInPath } from "../../../../src/studio-paths";
import { MatterShell } from "../../../components/MatterShell";
import { readStudioSession } from "../../../studio-session";
import { loadAuthenticatedMatter } from "../../matter-loader";
import { DisclosureStage } from "./disclosure-stage";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Stage 2: Disclosure & Knowledge Graph · Patent Studio",
  robots: { index: false, follow: false },
};

export default async function MatterDisclosurePage({
  params,
}: {
  params: Promise<{ matterId: string }>;
}) {
  const { matterId } = await params;
  const session = await readStudioSession();
  if (session.state !== "authenticated") redirect(signInPath());
  const matter = await loadAuthenticatedMatter(session.user, matterId);
  if (!matter) notFound();

  return (
    <MatterShell
      matterId={matter.matterId}
      matterTitle={matter.title} isSample={matter.isSample}
      active="disclosure"
      user={session.user}
      runtime={getRuntimeStatus()}
    >
      <DisclosureStage isSample={matter.isSample} matterId={matter.matterId} />
    </MatterShell>
  );
}
