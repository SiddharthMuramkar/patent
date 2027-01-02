import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getRuntimeStatus } from "../../src/matter-workflows";
import { readLookupPolicy } from "../../src/public-reference-approval";
import { signInPath } from "../../src/studio-paths";
import { AppShell } from "../components/AppShell";
import { StudioGate, StudioIcon } from "../studio-shell";
import { readStudioSession } from "../studio-session";
import { ReferenceLookup } from "./reference-lookup";
import styles from "./reference-lookup.module.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Public references · Patent Studio",
  robots: { index: false, follow: false },
};

export default async function PublicReferences() {
  const session = await readStudioSession();
  if (session.state === "signed-out") {
    redirect(signInPath());
  }
  if (session.state !== "authenticated") {
    return <StudioGate state={session.state} reference />;
  }
  if (!session.isOwner) {
    return <StudioGate state="restricted" reference />;
  }
  const enabled = Boolean(readLookupPolicy(session.config.origin));

  return (
    <AppShell user={session.user} runtime={getRuntimeStatus()}>
      <article className={styles.page}>
        <header className={styles.pageHeader}>
          <p className={styles.overline}><StudioIcon name="references" /> Reference desk / 02</p>
          <h1>Public references</h1>
          <p>Find already-public technical material at its original source. This desk is separate from drafting and is not a prior-art search.</p>
        </header>
        <div className={styles.desk}>
          <div className={styles.deskMain}>
            {enabled ? <ReferenceLookup /> : (
              <section className={styles.disabled} aria-labelledby="lookup-disabled">
                <div className={styles.disabledIcon}><StudioIcon name="lock" /></div>
                <p className={styles.overline}>Provider not approved</p>
                <h2 id="lookup-disabled">Lookup is disabled.</h2>
                <p>Public search requires separate provider approval. The drafting workspace is unaffected.</p>
                <a href="/workspace">Back to drafting <StudioIcon name="arrow" /></a>
              </section>
            )}
          </div>
          <aside className={styles.policy} aria-labelledby="reference-policy">
            <p className={styles.overline}><StudioIcon name="lock" /> Separation rules</p>
            <h2 id="reference-policy">Public material only.</h2>
            <ul>
              <li>Do not enter claims, inventor notes, drawings, drafts, or unpublished or sensitive details.</li>
              <li>Queries and results are never saved or fed into drafting, evidence, or inventor answers.</li>
              <li>Clearing this view does not control Parallel’s retention.</li>
            </ul>
          </aside>
        </div>
      </article>
    </AppShell>
  );
}
