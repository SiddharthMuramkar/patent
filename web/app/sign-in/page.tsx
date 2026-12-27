import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { authErrorCode, trackingJob, workspacePath } from "../../src/studio-paths";
import { AuthFolio } from "../auth-folio";
import { readStudioSession } from "../studio-session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign in · Patent Studio",
  description: "Sign in to Patent Studio with Google or WorkOS AuthKit.",
  robots: { index: false, follow: false },
};

export default async function SignInPage({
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
  return <AuthFolio initialMode="sign-in" job={job} error={error} />;
}
