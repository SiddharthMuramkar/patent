import { withAuth } from "@workos-inc/authkit-nextjs";
import type { Metadata } from "next";
import { authorizationFailure } from "../../src/access";
import { readLookupPolicy } from "../../src/public-reference-approval";
import { getWorkosConfig } from "../../src/workos-config";
import { ReferenceLookup } from "./reference-lookup";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Public references | Patent drafting pilot" };

export default async function PublicReferences() {
  const config = getWorkosConfig();
  let canSignIn = false;
  let isOwner = false;
  if (config) {
    try {
      const { user, impersonator } = await withAuth();
      const failure = authorizationFailure(config, user ? {
        email: user.email,
        emailVerified: user.emailVerified && !impersonator,
      } : null, config.projectId);
      canSignIn = failure === 401;
      isOwner = failure === null;
    } catch {
      // This page cannot depend on provider availability or disclose identity details.
    }
  }

  return (
    <main className="pilot">
      <header>
        <h1>Public references</h1>
        <a href="/">Back to drafting pilot</a>
      </header>
      <div className="pilot-workspace">
        {isOwner && config ? (
          <>
            <div className="pilot-banner">
              <p className="pilot-kicker">Public material only · Not a prior-art search</p>
              <p>Do not enter claims, inventor notes, drawings, drafts, or unpublished or sensitive details.</p>
              <p>Queries and results aren’t saved by the pilot and never feed drafting, evidence, or inventor answers. Clearing this view does not control Parallel’s retention.</p>
            </div>
            {readLookupPolicy(config.origin) ? <ReferenceLookup /> : (
              <p className="pilot-progress">Lookup is disabled pending separate provider approval. Drafting is unaffected.</p>
            )}
          </>
        ) : (
          <p>{canSignIn ? <a href="/sign-in">Sign in with WorkOS</a> : "Public references are unavailable or restricted to the verified owner."}</p>
        )}
      </div>
    </main>
  );
}
