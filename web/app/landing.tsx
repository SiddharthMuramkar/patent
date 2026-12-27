import Image from "next/image";
import type { UserIdentity } from "../src/access";
import { googleAuthPath, signInPath, signUpPath } from "../src/studio-paths";
import { userDisplayName, userInitials } from "./studio-shell";
import styles from "./landing.module.css";

const workflow = [
  {
    number: "01",
    title: "Assemble the record.",
    detail: "Start with supplied claims and approved inventor notes. Confirm which parts of each claim need support.",
    icon: "intake",
  },
  {
    number: "02",
    title: "Draft against the record.",
    detail: "Watch the specification take shape section by section. Missing technical facts surface as questions, not guesses.",
    icon: "draft",
  },
  {
    number: "03",
    title: "Review before you export.",
    detail: "Follow each claim element to its paragraph and source. Download an editable Word draft when structural checks pass.",
    icon: "review",
  },
] as const;

function Arrow({ down = false }: { down?: boolean }) {
  return (
    <svg viewBox="0 0 20 20" className={styles.arrow} fill="none" aria-hidden="true">
      <path d={down ? "M10 3.5v12.75m-4.75-4.75L10 16.25l4.75-4.75" : "M3.5 10h12.75m-4.75-4.75L16.25 10l-4.75 4.75"} stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function DocketIcon({ type }: { type: "intake" | "draft" | "review" }) {
  return (
    <span className={styles.docketIcon}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {type === "intake" && <path d="M4 5h6l2 2.5h8v10.75a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5Zm0 6h16m-11 4h6" />}
        {type === "draft" && <path d="M6 3.75h8l4 4v12.5H6zm8 0v4h4M9 11h6m-6 3h6m-6 3h3.5" />}
        {type === "review" && <><path d="M8 3.75h6l4 4v5m-4-9v4h4M6 20.25h5M8 3.75H6v16.5M9 11h5m-5 3h2"/><circle cx="17" cy="17" r="3.25"/><path d="m19.3 19.3 1.95 1.95"/></>}
      </svg>
    </span>
  );
}

function Brand() {
  return (
    <a className={styles.brand} href="/" aria-label="Patent Studio home">
      <Image src="/studio-mark.svg" alt="" width={39} height={39} unoptimized />
      <span>Patent<span className={styles.brandAccent}>Studio</span></span>
    </a>
  );
}

export function Landing({
  publicOnly = false,
  user,
}: {
  publicOnly?: boolean;
  user?: UserIdentity;
}) {
  const signedIn = Boolean(user && !publicOnly);
  const primaryHref = publicOnly ? "/pilot-status" : signedIn ? "/workspace" : signUpPath();
  const primaryLabel = publicOnly ? "Studio status" : signedIn ? "Open workspace" : "Get started free";

  return (
    <div className={styles.landing}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <Brand />
          <nav className={styles.nav} aria-label="Main navigation">
            <a href="#how-it-works">How it works</a>
            <a href="#sample-evidence">Sample evidence</a>
          </nav>
          <div className={styles.headerActions}>
            {publicOnly ? (
              <a href="/pilot-status" className={styles.ownerLink}>Studio status <Arrow /></a>
            ) : signedIn && user ? (
              <>
                <span className={styles.userPill} title={user.email}>
                  {user.profilePictureUrl ? (
                    <img
                      src={user.profilePictureUrl}
                      alt=""
                      width="24"
                      height="24"
                      referrerPolicy="no-referrer"
                      className={styles.userAvatar}
                    />
                  ) : (
                    <span className={styles.userInitials} aria-hidden="true">{userInitials(user)}</span>
                  )}
                  <span className={styles.userLabel}>{userDisplayName(user)}</span>
                </span>
                <a href="/workspace" className={styles.headerPrimary}>Workspace <Arrow /></a>
              </>
            ) : (
              <>
                <a href={signInPath()} className={styles.ownerLink}>Sign in</a>
                <a href={signUpPath()} className={styles.headerPrimary}>Get started <Arrow /></a>
              </>
            )}
          </div>
        </div>
      </header>

      <main className={styles.main}>
        <section className={styles.hero} aria-labelledby="landing-title">
          <div className={styles.heroCopy}>
            <p className={styles.eyebrow}><span aria-hidden="true" /> The patent drafting studio</p>
            <h1 id="landing-title">Every paragraph <em>has a source.</em></h1>
            <p className={styles.heroDescription}>Turn supplied claims and inventor notes into an editable patent specification. See what supports the draft before it leaves your desk.</p>
            <div className={styles.heroActions}>
              <a href={primaryHref} className={styles.primary}>{primaryLabel} <Arrow /></a>
              <a href="#how-it-works" className={styles.secondary}>See the process <Arrow down /></a>
            </div>
            <p className={styles.heroNote}>
              <span className={styles.statusDot} aria-hidden="true" />
              <span>
                {signedIn
                  ? "Signed in · Private isolated workspace"
                  : "Continue with Google or email · Private workspaces · For human review"}
              </span>
            </p>
          </div>

          <figure className={styles.plate}>
            <div className={styles.plateTop}>
              <span><span className={styles.plateNumber}>01</span> Illustration plate</span>
              <span className={styles.plateIndex}><span aria-hidden="true">✦</span> Sample exhibit</span>
            </div>
            <Image
              src="/moon-sorter-plate.svg"
              width={580}
              height={384}
              alt="Exploded sketch of a striped ramp above a tray, with a separate felt stop and two crescent-shaped toy pieces."
              className={styles.plateArtwork}
              loading="eager"
              fetchPriority="high"
              unoptimized
            />
            <figcaption className={styles.plateCaption}>
              <div>
                <span className={styles.plateLabel}>FIG. 01</span>
                <span>Tabletop moon sorter</span>
              </div>
              <span className={styles.plateScale}>Concept sketch <span aria-hidden="true">/</span> Not to scale</span>
            </figcaption>
          </figure>
        </section>

        <section className={styles.evidence} id="sample-evidence" aria-labelledby="evidence-title">
          <div className={styles.evidenceIntro}>
            <div className={styles.evidenceKicker}><span aria-hidden="true">✦</span> Sample evidence</div>
            <h2 id="evidence-title">Follow the trail.</h2>
            <p>Illustrative draft · Structured claim trace</p>
          </div>
          <ol className={styles.evidenceList}>
            <li className={styles.evidenceStep}>
              <div className={styles.evidenceTag}><code>C2.E1</code><span>Claim element</span></div>
              <p>“a felt stop”</p>
            </li>
            <li className={styles.evidenceStep}>
              <div className={styles.evidenceTag}><code>[0007]</code><span>Draft paragraph</span></div>
              <p>Felt lines the tray edge to stop the toy moon.</p>
            </li>
            <li className={styles.evidenceStep}>
              <div className={styles.evidenceTag}><code>S2</code><span>Inventor note</span></div>
              <p>“A piece of felt lines the tray edge and stops a toy moon.”</p>
              <small>Imaginary notebook, page 2</small>
            </li>
          </ol>
        </section>

        <section className={styles.method} id="how-it-works" aria-labelledby="method-title">
          <div className={styles.methodIntro}>
            <p className={styles.eyebrow}><span aria-hidden="true" /> The workflow</p>
            <h2 id="method-title">From intake to <em>human review.</em></h2>
            <p className={styles.methodDescription}>Your claims stay verbatim. The draft shows its sources. A human reviewer makes the final judgment.</p>
          </div>
          <ol className={styles.methodList}>
            {workflow.map((step) => (
              <li key={step.number}>
                <DocketIcon type={step.icon} />
                <div className={styles.methodStep}>
                  <h3>{step.title}</h3>
                  <p>{step.detail}</p>
                </div>
                <span className={styles.methodNumber} aria-hidden="true">{step.number}</span>
              </li>
            ))}
          </ol>
        </section>

        <section className={styles.gate} aria-labelledby="gate-title">
          <div className={styles.gateCopy}>
            <p className={styles.gateKicker}><span aria-hidden="true">✦</span> {signedIn ? "Your workspace" : "Open access"}</p>
            <h2 id="gate-title">Review the draft. <em>Keep the trail.</em></h2>
            <p>
              {publicOnly
                ? "The public overview is live. Sign in at patentxts.online to open your drafting workspace."
                : signedIn
                  ? "Your isolated drafting workspace is ready. Freeze revisions, trace evidence, and export editable DOCX files."
                  : "Create an account in seconds with Google or email. Drafts are prepared for human review, not for filing."}
            </p>
          </div>
          <div className={styles.gateActions}>
            <a href={primaryHref} className={styles.gateButton}>{primaryLabel} <Arrow /></a>
            {!signedIn && !publicOnly && (
              <a href={googleAuthPath()} className={styles.gateGhost}>Continue with Google <Arrow /></a>
            )}
          </div>
        </section>
      </main>

      <footer className={styles.footer}>
        <Brand />
        <p className={styles.footerNote}>Drafts for review, not for filing.</p>
        <a className={styles.backToTop} href="#landing-title">Back to top <span aria-hidden="true">↑</span></a>
        <p className={styles.footerContact}>
          Write to us at <a href="mailto:contact@patentxts.online">contact@patentxts.online</a>. Do not email unpublished invention material.{" "}
          <a href="/privacy">Privacy policy</a>
        </p>
      </footer>
    </div>
  );
}
