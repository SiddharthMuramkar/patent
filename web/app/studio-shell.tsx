import type { ReactNode } from "react";
import type { UserIdentity } from "../src/access";
import { signInPath, workspacePath } from "../src/studio-paths";
import styles from "./studio-shell.module.css";

type View = "workspace" | "references" | "compliance";

function Mark() {
  return (
    <a href="/" className={styles.brand}>
      <img src="/studio-mark.svg" alt="" width="36" height="36" />
      <span>Patent <em>Studio</em></span>
    </a>
  );
}

export function userDisplayName(user: UserIdentity): string {
  const full = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
  return full || user.email;
}

export function userInitials(user: UserIdentity): string {
  const parts = [user.firstName, user.lastName]
    .filter((part): part is string => Boolean(part && part.trim()))
    .map((part) => part.trim()[0]?.toUpperCase() ?? "");
  if (parts.length > 0) return parts.join("").slice(0, 2);
  return user.email.slice(0, 2).toUpperCase();
}

export function StudioIcon({ name }: { name: "draft" | "references" | "external" | "lock" | "arrow" | "back" | "exit" }) {
  const paths = {
    draft: <><path d="M6 3.5h7l3 3V16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" /><path d="M12.5 3.5v3.75H16M8 10.25h5M8 13h5" /></>,
    references: <><path d="M4 4.5h9.5M4 8h5M4 11.5h3" /><circle cx="12.6" cy="11.5" r="3.1" /><path d="m15 13.9 2.25 2.25" /></>,
    external: <><path d="M11 4.5h4.5V9M15 5l-6 6M8.5 5.5H4.75v9.75h9.75V12" /></>,
    lock: <><rect x="5" y="9" width="10" height="7.5" rx="1.4" /><path d="M7.25 9V6.5a2.75 2.75 0 0 1 5.5 0V9M10 12v1.5" /></>,
    arrow: <path d="M3.75 10h12.5m-4.5-4.5 4.5 4.5-4.5 4.5" />,
    back: <path d="M16.25 10H3.75m4.5-4.5L3.75 10l4.5 4.5" />,
    exit: <path d="M9.5 4.5h-5v11h5M8 10h8m-3-3 3 3-3 3" />,
  };
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}

function SignOut() {
  return (
    <form method="post" action="/sign-out">
      <button className={styles.signOut} type="submit"><StudioIcon name="exit" />Sign out</button>
    </form>
  );
}

function AccountBadge({ user }: { user: UserIdentity }) {
  const label = userDisplayName(user);
  return (
    <div className={styles.accountBadge} title={user.email}>
      {user.profilePictureUrl ? (
        <img
          src={user.profilePictureUrl}
          alt=""
          width="28"
          height="28"
          referrerPolicy="no-referrer"
          className={styles.avatar}
        />
      ) : (
        <span className={styles.initials} aria-hidden="true">{userInitials(user)}</span>
      )}
      <span className={styles.accountName}>{label}</span>
    </div>
  );
}

function StudioFooter() {
  return (
    <footer className={styles.footer}>
      <span>Patent Studio<span className={styles.footerDivider}> / </span>Drafting workspace</span>
      <span>Draft — for review, not for filing</span>
    </footer>
  );
}

export function StudioShell({
  active,
  user,
  showReferences = false,
  children,
}: {
  active: View;
  user?: UserIdentity;
  showReferences?: boolean;
  children: ReactNode;
}) {
  return (
    <>
      <a className="skip-link" href="#studio-content">Skip to content</a>
      <header className={styles.appHeader}>
        <div className={styles.headerInner}>
          <Mark />
          <nav className={styles.nav} aria-label="Workspace">
            <a href="/workspace" aria-current={active === "workspace" ? "page" : undefined}><StudioIcon name="draft" />Drafting</a>
            {showReferences && (
              <a href="/public-references" aria-current={active === "references" ? "page" : undefined}><StudioIcon name="references" />Public references</a>
            )}
            <a href="/compliance" aria-current={active === "compliance" ? "page" : undefined}><StudioIcon name="lock" />Compliance</a>
          </nav>
          <div className={styles.accountGroup}>
            {user && <AccountBadge user={user} />}
            <SignOut />
          </div>
        </div>
      </header>
      <main id="studio-content" className={styles.main}>{children}</main>
      <StudioFooter />
    </>
  );
}

export function StudioGate({
  state,
  job,
  reference = false,
}: {
  state: "signed-out" | "unverified" | "restricted" | "unavailable" | "preview" | "public-only";
  job?: string;
  reference?: boolean;
}) {
  const copy = {
    "signed-out": {
      kicker: reference ? "Reference desk" : "Workspace access",
      title: reference ? "Public references" : "Your drafting workspace.",
      body: reference
        ? "Sign in to review public technical references, separately from drafting."
        : "Sign in with Google or email to prepare, trace, and review your patent drafts.",
    },
    unverified: {
      kicker: "Email verification required",
      title: "Verify your email.",
      body: "Confirm your email address in your inbox, then sign in again to open your private drafting workspace.",
    },
    restricted: {
      kicker: reference ? "Owner desk" : "Access notice",
      title: reference ? "Reference desk is owner-only." : "Access is restricted.",
      body: reference
        ? "Public reference search is currently limited to the workspace owner. Your drafting workspace is ready to use."
        : "This account does not have access to this workspace. Sign out to switch accounts.",
    },
    "public-only": {
      kicker: "Overview address",
      title: "Patent Studio.",
      body: "You’re viewing the public Patent Studio overview. Sign in at patentxts.online to open your drafting workspace.",
    },
    preview: {
      kicker: "Preview build",
      title: "Design preview.",
      body: "This preview shows the public site. Interactive authentication runs on the configured production environment.",
    },
    unavailable: {
      kicker: "Temporarily unavailable",
      title: "Sign-in unavailable.",
      body: "Your workspace can’t open right now. Wait a moment and try again.",
    },
  }[state];

  return (
    <>
      <a className="skip-link" href="#studio-content">Skip to content</a>
      <header className={styles.appHeader}>
        <div className={styles.headerInner}>
          <Mark />
          <a className={styles.overviewLink} href="/"><StudioIcon name="back" /> Overview</a>
        </div>
      </header>
      <main className={styles.gateMain} id="studio-content">
        <section className={styles.gate} aria-labelledby="gate-title">
          <div className={styles.gateContent}>
            <p className={styles.kicker}><StudioIcon name="lock" /> {copy.kicker}</p>
            <h1 id="gate-title">{copy.title}</h1>
            <p className={styles.gateCopy}>{copy.body}</p>
            {state === "signed-out" && <a className={styles.primary} href={signInPath(job)}>Sign in to Patent Studio <StudioIcon name="arrow" /></a>}
            {state === "unverified" && <SignOut />}
            {state === "restricted" && (reference ? (
              <a className={styles.primary} href="/workspace">Back to drafting <StudioIcon name="arrow" /></a>
            ) : (
              <SignOut />
            ))}
            {(state === "preview" || state === "public-only") && <a className={styles.primary} href="/">Back to overview <StudioIcon name="arrow" /></a>}
            {state === "unavailable" && <a className={styles.primary} href={reference ? "/public-references" : workspacePath(job)}>Try again <StudioIcon name="arrow" /></a>}
            <p className={styles.pilotNote}>Patent Studio · Drafts for human review</p>
          </div>
          <div className={styles.gatePlate} aria-hidden="true">
            <div className={styles.plateHeader}><span>PATENT STUDIO</span><span>01—A</span></div>
            <div className={styles.plateDrawing}>
              <svg viewBox="0 0 244 198" fill="none" focusable="false">
                <path d="M35 137 122 184 209 137M35 105l87 47 87-47M35 73l87 47 87-47" stroke="#a98d55" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                <path d="m35 73 87-47 87 47-87 47z" fill="#26332a" stroke="#e4bd75" strokeWidth="1.5" strokeLinejoin="round" />
                <path d="m76 72 45 25 45-25-45-25zM108 73l13 7 13-7-13-7zM122 120v63M35 73v64M209 73v64" stroke="#a98d55" strokeWidth="1" strokeDasharray="2 5" strokeLinecap="round" />
                <path d="m87 101 35 19 34-18m-34-76 2-10m85 57 16-7" stroke="#deb877" strokeWidth="1.5" strokeLinecap="round" />
                <circle cx="125" cy="13" r="2.5" stroke="#a98d55" /><circle cx="230" cy="64" r="2.5" stroke="#a98d55" />
              </svg>
            </div>
            <div className={styles.plateFooter}><span>CLAIM</span><span>→</span><span>DRAFT</span><span>→</span><span>SOURCE</span></div>
          </div>
        </section>
      </main>
      <StudioFooter />
    </>
  );
}
