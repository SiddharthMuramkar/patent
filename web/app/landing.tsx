import Image from "next/image";
import Link from "next/link";
import type { UserIdentity } from "../src/access";
import { getRuntimeStatus } from "../src/matter-workflows";
import { googleAuthPath, signInPath, signUpPath } from "../src/studio-paths";
import { userDisplayName, userInitials } from "./studio-shell";
import styles from "./landing.module.css";

const stages = [
  {
    number: "01",
    title: "Pre-Intake Compliance & FFL Gate",
    detail: "Declare inventor residence, conception/RTP loci, and public disclosures. Evaluates India §39 and US §184 foreign-filing license paths before any drafting begins.",
  },
  {
    number: "02",
    title: "Disclosure & Provenance Knowledge Graph",
    detail: "Upload inventor notes, extract span-anchored KG nodes, quarantine AI hypotheses for explicit human Accept/Edit/Reject, and answer gap-driven interview questions.",
  },
  {
    number: "03",
    title: "Fee-Aware Claim Tree & Freeze Gate",
    detail: "Draft or paste verbatim claims, tag every claim element to KG nodes, monitor US/India claim-fee budgets in real time, and cryptographically freeze claims before specification drafting.",
  },
  {
    number: "04",
    title: "Grounded Specification & 5-Axis Review",
    detail: "Generate numbered paragraphs anchored to KG evidence, edit slots inline without breaking the claim freeze, and review cross-family 5-axis rubric scores and soft-tier waivers.",
  },
  {
    number: "05",
    title: "Formal Drawings — Track A & Track B",
    detail: "Render rule-checked vector PDF/A-1b figures (US, PCT, India profiles) with monotonic reference numerals, or export layered SVG handoffs for external patent illustrators.",
  },
  {
    number: "06",
    title: "Dual-DOCX Filing Packages & Human Sign-Off",
    detail: "Build US Utility/Provisional and India Complete/Provisional packages with redline + clean DOCX, fee sheets, and starter deadlines. Software never auto-signs or auto-files.",
  },
] as const;

const platformModules = [
  {
    tag: "Air-Gapped",
    title: "Prior-Art Search Sandbox",
    detail: "Separate search session with automated claim/PII/codename scrubber, explicit dispatch approval, and direct staging into your IDS ledger.",
  },
  {
    tag: "Duty of Disclosure",
    title: "IDS & India Form 3 Ledger",
    detail: "Track references with 37 CFR §1.97(h) no-materiality framing, automatic §1.17(v) size-fee tiers ($0/$200/$500/$800), and foreign counterpart schedules.",
  },
  {
    tag: "Global",
    title: "PCT, EPO & CN/JP/KR Profiles",
    detail: "RO/ISA selection, EPO Rule 43 / Art. 123(2) structural checks, national-phase handoffs, and downloadable international profile packages.",
  },
  {
    tag: "Statutory",
    title: "Docketing & Content-Free .ics",
    detail: "Immutable event ledger, statutory deadline rules across US/IN/PCT, missed-deadline remediation checklists, and zero-content calendar exports.",
  },
  {
    tag: "Microsoft Word",
    title: "Word Add-in Review Seam",
    detail: "Short-lived memory-only tokens, anchored review working copies, bidirectional findings/comments sync, and real-time slot locking.",
  },
  {
    tag: "Governance",
    title: "Mode A/B Isolation & Enterprise Controls",
    detail: "Per-matter split-key DEK crypto-erasure, ethical walls, litigation holds, SIEM CloudEvents streaming, BYO-KMS, and PrivateLink readiness.",
  },
] as const;

function Arrow({ down = false }: { down?: boolean }) {
  return (
    <svg viewBox="0 0 20 20" className={styles.arrow} fill="none" aria-hidden="true">
      <path
        d={down ? "M10 3.5v12.75m-4.75-4.75L10 16.25l4.75-4.75" : "M3.5 10h12.75m-4.75-4.75L16.25 10l-4.75 4.75"}
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Brand() {
  return (
    <Link className={styles.brand} href="/" aria-label="Patent Studio home">
      <Image src="/studio-mark.svg" alt="" width={39} height={39} unoptimized />
      <span>
        Patent <span className={styles.brandAccent}>Studio</span>
      </span>
    </Link>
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
  const runtime = getRuntimeStatus();
  const unavailable = runtime.engineMode === "unavailable";
  const primaryHref = publicOnly ? "/pilot-status" : signedIn ? "/workspace" : signUpPath();
  const primaryLabel = publicOnly ? "Studio status" : signedIn ? "Open Matters Dashboard" : "Get started free";

  return (
    <div className={styles.landing}>
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      <div
        className="ps-runtime-bar"
        data-mode={runtime.syntheticDemo || unavailable ? "synthetic" : "zdr"}
        role="region"
        aria-label="Drafting engine status"
      >
        <div className="ps-runtime-inner">
          <div className="ps-runtime-lead">
            <span className={runtime.syntheticDemo || unavailable ? "ps-badge ps-badge-demo" : "ps-badge ps-badge-info"}>
              {unavailable ? "Drafting engine unavailable" : runtime.syntheticDemo
                ? "Synthetic Demo Mode"
                : runtime.engineMode === "openrouter_zdr"
                  ? "OpenRouter configured"
                  : "Vercel AI Gateway configured"}
            </span>
            <span>
              {unavailable ? "The drafting provider requires configuration." : runtime.syntheticDemo
                ? "Practice with fictional invention data. Generated documents are for workflow review only."
                : "Confidential inference requires verified US-only retention terms and explicit release approval."}
            </span>
          </div>
          <Link href="/legal/security" style={{ color: "inherit", fontWeight: 600 }}>
            Security & ZDR
          </Link>
        </div>
      </div>

      <header className={styles.header}>
        <div className={styles.headerInner}>
          <Brand />
          <nav className={styles.nav} aria-label="Main navigation">
            <a href="#how-it-works">6-Stage Studio</a>
            <a href="#platform-modules">Platform</a>
            <a href="#sample-evidence">Evidence Trail</a>
            <Link href="/legal/security">Security</Link>
          </nav>
          <div className={styles.headerActions}>
            {publicOnly ? (
              <a href="/pilot-status" className={styles.ownerLink}>
                Studio status <Arrow />
              </a>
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
                    <span className={styles.userInitials} aria-hidden="true">
                      {userInitials(user)}
                    </span>
                  )}
                  <span className={styles.userLabel}>{userDisplayName(user)}</span>
                </span>
                <Link href="/onboarding" className={styles.ownerLink}>
                  Guided setup
                </Link>
                <Link href="/workspace" className={styles.headerPrimary}>
                  Workspace <Arrow />
                </Link>
              </>
            ) : (
              <>
                <a href={signInPath()} className={styles.ownerLink}>
                  Sign in
                </a>
                <a href={signUpPath()} className={styles.headerPrimary}>
                  Get started <Arrow />
                </a>
              </>
            )}
          </div>
        </div>
      </header>

      <main id="main-content" className={styles.main}>
        <section className={styles.hero} aria-labelledby="landing-title">
          <div className={styles.heroCopy}>
            <p className={styles.eyebrow}>
              <span aria-hidden="true" /> Evidence-grounded patent drafting studio
            </p>
            <h1 id="landing-title">
              Every paragraph <em>has a source.</em>
            </h1>
            <p className={styles.heroDescription}>
              Guide a patent matter from pre-intake foreign-filing compliance and inventor disclosures through
              frozen claims, grounded specifications, formal PDF/A-1b drawings, and dual-DOCX review packages —
              with human practitioners firmly in control at every gate.
            </p>
            <div className={styles.heroActions}>
              <a href={primaryHref} className={styles.primary}>
                {primaryLabel} <Arrow />
              </a>
              {signedIn ? (
                <Link href="/onboarding" className={styles.secondary}>
                  Guided 3-step setup <Arrow />
                </Link>
              ) : (
                <a href="#how-it-works" className={styles.secondary}>
                  Explore the 6 stages <Arrow down />
                </a>
              )}
            </div>
            <p className={styles.heroNote}>
              <span className={styles.statusDot} aria-hidden="true" />
              <span>
                {signedIn
                  ? "Signed in · Isolated Mode A/B tenancy · Drafts require human review"
                  : "Confidential drafting requires verified retention terms and approval. Practice mode uses fictional data."}
              </span>
            </p>
          </div>

          <figure className={styles.plate}>
            <div className={styles.plateTop}>
              <span>
                <span className={styles.plateNumber}>01</span> Illustration plate
              </span>
              <span className={styles.plateIndex}>
                <span aria-hidden="true">✦</span> Sample exhibit
              </span>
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
              <span className={styles.plateScale}>
                Concept sketch <span aria-hidden="true">/</span> Not to scale
              </span>
            </figcaption>
          </figure>
        </section>

        <section className={styles.evidence} id="sample-evidence" aria-labelledby="evidence-title">
          <div className={styles.evidenceIntro}>
            <div className={styles.evidenceKicker}>
              <span aria-hidden="true">✦</span> Sample evidence
            </div>
            <h2 id="evidence-title">Follow the trail.</h2>
            <p>Illustrative draft · Structured claim-to-source provenance</p>
          </div>
          <ol className={styles.evidenceList}>
            <li className={styles.evidenceStep}>
              <div className={styles.evidenceTag}>
                <code>C2.E1</code>
                <span>Claim element</span>
              </div>
              <p>“a felt stop”</p>
            </li>
            <li className={styles.evidenceStep}>
              <div className={styles.evidenceTag}>
                <code>[0007]</code>
                <span>Draft paragraph</span>
              </div>
              <p>Felt lines the tray edge to stop the toy moon.</p>
            </li>
            <li className={styles.evidenceStep}>
              <div className={styles.evidenceTag}>
                <code>KG.N0002</code>
                <span>Inventor note · S2</span>
              </div>
              <p>“A piece of felt lines the tray edge and stops a toy moon.”</p>
              <small>Approved disclosure record · span-anchored</small>
            </li>
          </ol>
        </section>

        <section className={styles.method} id="how-it-works" aria-labelledby="method-title">
          <div className={styles.methodIntro}>
            <p className={styles.eyebrow}>
              <span aria-hidden="true" /> The 6-Stage Studio
            </p>
            <h2 id="method-title">
              From intake to <em>human sign-off.</em>
            </h2>
            <p className={styles.methodDescription}>
              Every stage enforces explicit compliance, provenance, and review gates. Nothing is silently invented,
              auto-signed, or auto-filed.
            </p>
          </div>
          <ol className={styles.methodList}>
            {stages.map((step) => (
              <li key={step.number}>
                <span className="ps-badge ps-badge-zdr ps-mono">Stage {step.number}</span>
                <div className={styles.methodStep}>
                  <h3>{step.title}</h3>
                  <p>{step.detail}</p>
                </div>
                <span className={styles.methodNumber} aria-hidden="true">
                  {step.number}
                </span>
              </li>
            ))}
          </ol>
        </section>

        <section id="platform-modules" aria-labelledby="modules-title" className="ps-stack" style={{ paddingBlock: "2.5rem" }}>
          <div className="ps-stack-sm">
            <p className="ps-kicker">Full Platform Capabilities</p>
            <h2 id="modules-title" className="ps-h1">
              Built for solo inventors <em>and</em> patent firms.
            </h2>
            <p className="ps-lead">
              Every module shares tenant-isolated Postgres Row-Level Security, split-key encryption, and auditable
              state transitions.
            </p>
          </div>
          <div className="ps-grid-3">
            {platformModules.map((mod) => (
              <article key={mod.title} className="ps-card">
                <div className="ps-card-body">
                  <div>
                    <span className="ps-badge ps-badge-info">{mod.tag}</span>
                  </div>
                  <h3 className="ps-h3">{mod.title}</h3>
                  <p className="ps-muted ps-small">{mod.detail}</p>
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className={styles.gate} aria-labelledby="gate-title">
          <div className={styles.gateCopy}>
            <p className={styles.gateKicker}>
              <span aria-hidden="true">✦</span> {signedIn ? "Your workspace" : "Guided onboarding"}
            </p>
            <h2 id="gate-title">
              Review the draft. <em>Keep the trail.</em>
            </h2>
            <p>
              {publicOnly
                ? "The public overview is live. Sign in at patentxts.online to open your drafting workspace."
                : signedIn
                  ? "Jump into your Matters Dashboard or run the 3-step setup wizard with a pre-loaded synthetic Tabletop Moon Sorter matter."
                  : "Sign in with Google or email to configure your jurisdiction, accept mandatory UPL disclosures, and test a complete matter end-to-end."}
            </p>
          </div>
          <div className={styles.gateActions}>
            <a href={primaryHref} className={styles.gateButton}>
              {primaryLabel} <Arrow />
            </a>
            {signedIn ? (
              <Link href="/onboarding" className={styles.gateGhost}>
                3-Step Onboarding <Arrow />
              </Link>
            ) : !publicOnly ? (
              <a href={googleAuthPath()} className={styles.gateGhost}>
                Continue with Google <Arrow />
              </a>
            ) : null}
          </div>
        </section>
      </main>

      <footer className={styles.footer}>
        <Brand />
        <p className={styles.footerNote}>
          Drafts for human review — not legal advice, never auto-signed, never auto-filed.
        </p>
        <a className={styles.backToTop} href="#landing-title">
          Back to top <span aria-hidden="true">↑</span>
        </a>
        <p className={styles.footerContact}>
          <Link href="/legal/privacy">Privacy</Link> · <Link href="/legal/terms">Terms & UPL</Link> ·{" "}
          <Link href="/legal/dpa">DPA</Link> · <Link href="/legal/security">US ZDR & Security</Link> ·{" "}
          <Link href="/legal/subprocessors">Subprocessors</Link> ·{" "}
          <a href="mailto:contact@patentxts.online">contact@patentxts.online</a> (never email unpublished disclosures)
        </p>
      </footer>
    </div>
  );
}
