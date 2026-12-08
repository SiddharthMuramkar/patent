import { withAuth } from "@workos-inc/authkit-nextjs";
import { authorizationFailure } from "../src/access";
import { getWorkosConfig } from "../src/workos-config";
import { jobIdPattern } from "../src/jobs";
import { Pilot } from "./pilot";

export const dynamic = "force-dynamic";

export default async function Page({ searchParams }: { searchParams: Promise<{ job?: string | string[] }> }) {
  const config = getWorkosConfig();
  let problem: string | undefined = config ? undefined : "This pilot is not configured.";
  let canSignIn = false;
  let isOwner = false;
  let signedIn = false;
  if (config) {
    try {
      const { user, impersonator } = await withAuth();
      signedIn = Boolean(user);
      const access = authorizationFailure(config, user ? {
        email: user.email,
        emailVerified: user.emailVerified && !impersonator,
      } : null, config.projectId);
      isOwner = access === null;
      canSignIn = access === 401;
      if (!canSignIn && !isOwner) problem = "Access is restricted to the verified owner.";
    } catch {
      process.stderr.write("web.auth_page_failed\n");
      problem = "Sign-in is temporarily unavailable.";
    }
  }
  const { job } = await searchParams;
  const jobId = typeof job === "string" && jobIdPattern.test(job) ? job : undefined;

  return (
    <main className="pilot">
      <header>
        <p>Synthetic only · Invite only</p>
        <h1>Patent drafting pilot</h1>
        {signedIn && <form method="post" action="/sign-out"><button type="submit">Sign out</button></form>}
      </header>
      {canSignIn && <p><a href={jobId ? `/sign-in?job=${jobId}` : "/sign-in"}>Sign in with WorkOS</a></p>}
      {problem && <p>{problem}</p>}
      {isOwner && <nav aria-label="Pilot workspace"><a href="/public-references">Public references</a></nav>}
      {isOwner && config && <Pilot projectId={config.projectId} initialJobId={jobId} />}
    </main>
  );
}
