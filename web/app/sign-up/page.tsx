import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { authErrorCode, trackingJob, workspacePath } from "../../src/studio-paths";
import { AuthFolio } from "../auth-folio";
import { readStudioSession } from "../studio-session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Create account · Patent Studio",
  description: "Create a Patent Studio workspace with Google or WorkOS AuthKit.",
  robots: { index: false, follow: false },
};

export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<{ job?: string | string[]; error?: string | string[] }>;
}) {
  const params = await searchParams;
  const job = trackingJob(params.job);
  const error = authErrorCode(params.error);
  const session = await readStudioSession();
  if (session.state === "authenticated") {
    redirect(workspacePath(job));
  }
  return <AuthFolio initialMode="sign-up" job={job} error={error} />;
}
