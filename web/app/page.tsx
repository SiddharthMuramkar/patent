import type { Metadata } from "next";
import { Landing } from "./landing";
import { readStudioSession } from "./studio-session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Patent Studio — Every paragraph has a source",
  description: "Turn verbatim claims and inventor-approved evidence into an editable patent draft for human review.",
};

export default async function Page() {
  const session = await readStudioSession();
  return <Landing user={session.state === "authenticated" ? session.user : undefined} />;
}
