"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
  authStartPath,
  googleAuthPath,
  signInPath,
  signUpPath,
  type AuthErrorCode,
} from "../src/studio-paths";
import styles from "./auth-folio.module.css";

type Mode = "sign-in" | "sign-up";

const errorMessages: Record<AuthErrorCode, { title: string; body: string }> = {
  cancelled: {
    title: "Google sign-in was cancelled",
    body: "No worries — continue with Google or use your email below whenever you’re ready.",
  },
  session_expired: {
    title: "Sign-in session expired",
    body: "For security, verification sessions expire after 10 minutes. Start a fresh sign-in below.",
  },
  google_unavailable: {
    title: "Google sign-in could not be completed",
    body: "Try Google again or continue seamlessly with your email via WorkOS AuthKit.",
  },
  auth_failed: {
    title: "Sign-in could not be completed",
    body: "Return below to try again with Google, email magic code, password, or passkey.",
  },
};

function GoogleMark() {
  return (
    <svg className={styles.googleIcon} viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.49 12.27c0-.79-.07-1.55-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.07 7.93-2.9l-3.87-3c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.71-4.95H1.29v3.1A12 12 0 0 0 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.29 14.3A7.22 7.22 0 0 1 4.91 12c0-.8.14-1.58.38-2.3V6.6H1.29A12 12 0 0 0 0 12c0 1.94.46 3.77 1.29 5.4l4-3.1Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.76 0 3.34.61 4.59 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.6l4 3.1c.94-2.84 3.59-4.95 6.71-4.95Z"
      />
    </svg>
  );
}

function ArrowIcon() {
  return (
    <svg className={styles.arrow} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M3.75 10h12.5m-4.5-4.5 4.5 4.5-4.5 4.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function BackIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M16.25 10H3.75m4.5-4.5L3.75 10l4.5 4.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function AuthFolio({
  initialMode,
  job,
  error,
}: {
  initialMode: Mode;
  job?: string;
  error?: AuthErrorCode;
}) {
  const [mode, setMode] = useState<Mode>(initialMode);
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState<"google" | "email" | null>(null);

  // Reset pending state when restored from browser bfcache (Back button).
  useEffect(() => {
    const resetPending = () => setPending(null);
    const onVisibility = () => {
      if (document.visibilityState === "visible") setPending(null);
    };
    window.addEventListener("pageshow", resetPending);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pageshow", resetPending);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const isSignUp = mode === "sign-up";
  const googleHref = googleAuthPath(job);
  const directAuthKitHref = authStartPath(mode, job);
  const errorNotice = error ? errorMessages[error] : null;

  function switchMode(next: Mode) {
    if (next === mode || pending) return;
    setMode(next);
    const nextHref = next === "sign-up" ? signUpPath(job) : signInPath(job);
    window.history.replaceState(null, "", nextHref);
  }

  function handleEmailSubmit(event: FormEvent<HTMLFormElement>) {
    if (pending) {
      event.preventDefault();
      return;
    }
    setPending("email");
  }

  return (
    <div className={styles.page}>
      <a className="skip-link" href="#auth-panel">
        Skip to sign-in
      </a>

      <header className={styles.topBar}>
        <a href="/" className={styles.brand} aria-label="Patent Studio home">
          <img src="/studio-mark.svg" alt="" width="36" height="36" />
          <span>
            Patent <span className={styles.brandAccent}>Studio</span>
          </span>
        </a>
        <a href="/" className={styles.backLink}>
          <BackIcon />
          <span>Overview</span>
        </a>
      </header>

      <main id="auth-panel" className={styles.main}>
        <section className={styles.folio} aria-labelledby="auth-heading">
          <div className={styles.formPane}>
            <div className={styles.paneHeader}>
              <div className={styles.modeSwitch} role="tablist" aria-label="Authentication mode">
                <a
                  href={signInPath(job)}
                  role="tab"
                  aria-selected={!isSignUp}
                  className={styles.modeTab}
                  data-active={!isSignUp || undefined}
                  onClick={(event) => {
                    event.preventDefault();
                    switchMode("sign-in");
                  }}
                >
                  Sign in
                </a>
                <a
                  href={signUpPath(job)}
                  role="tab"
                  aria-selected={isSignUp}
                  className={styles.modeTab}
                  data-active={isSignUp || undefined}
                  onClick={(event) => {
                    event.preventDefault();
                    switchMode("sign-up");
                  }}
                >
                  Create account
                </a>
              </div>

              <p className={styles.kicker}>
                <span aria-hidden="true">✦</span>
                {isSignUp ? "New drafting workspace" : "Workspace access"}
              </p>

              <h1 id="auth-heading" className={styles.heading}>
                {isSignUp ? (
                  <>
                    Open your <em>patent studio.</em>
                  </>
                ) : (
                  <>
                    Return to your <em>drafting desk.</em>
                  </>
                )}
              </h1>

              <p className={styles.subtitle}>
                {isSignUp
                  ? "Start with your own isolated workspace, full claim traceability, and clean DOCX export."
                  : "Pick up right where your claims, inventor notes, and draft revisions left off."}
              </p>
            </div>

            {errorNotice && (
              <div className={styles.notice} role="status" aria-live="polite">
                <strong>{errorNotice.title}</strong>
                <p>{errorNotice.body}</p>
              </div>
            )}

            <div className={styles.actions}>
              <a
                href={googleHref}
                className={styles.googleCta}
                data-pending={pending === "google" || undefined}
                aria-busy={pending === "google"}
                onClick={() => setPending("google")}
              >
                <span className={styles.googleLead}>
                  <span className={styles.googleBadge}>
                    {pending === "google" ? <span className={styles.spinner} aria-hidden="true" /> : <GoogleMark />}
                  </span>
                  <span className={styles.googleCopy}>
                    <span className={styles.googleTitle}>
                      {pending === "google"
                        ? "Connecting to Google…"
                        : isSignUp
                          ? "Sign up with Google"
                          : "Continue with Google"}
                    </span>
                    <span className={styles.googleSub}>Instant workspace access · Verified automatically</span>
                  </span>
                </span>
                <span className={styles.googleTrail}>
                  <span className={styles.fastestPill}>Recommended</span>
                  <ArrowIcon />
                </span>
              </a>

              <div className={styles.divider} role="separator">
                <span>or continue with email</span>
              </div>

              <form
                method="get"
                action="/auth/start"
                className={styles.emailForm}
                onSubmit={handleEmailSubmit}
              >
                <input type="hidden" name="mode" value={mode} />
                {job && <input type="hidden" name="job" value={job} />}

                <label className={styles.field} htmlFor="auth-email">
                  <span>Email address</span>
                  <input
                    id="auth-email"
                    name="email"
                    type="email"
                    autoComplete="email"
                    inputMode="email"
                    placeholder="you@studio.com"
                    value={email}
                    disabled={pending !== null}
                    onChange={(event) => setEmail(event.target.value)}
                  />
                </label>

                <button
                  type="submit"
                  className={styles.emailCta}
                  disabled={pending !== null}
                >
                  <span>
                    {pending === "email"
                      ? "Opening WorkOS AuthKit…"
                      : isSignUp
                        ? "Create account with email"
                        : "Continue with email"}
                  </span>
                  <ArrowIcon />
                </button>
              </form>

              <p className={styles.methodsLine}>
                Supports magic code, password, passkey, and SSO ·{" "}
                <a
                  href={directAuthKitHref}
                  onClick={() => setPending("email")}
                >
                  More sign-in options
                </a>
              </p>
            </div>

            <footer className={styles.paneFooter}>
              <span>Mode A (Solo) & Mode B (Firm) workspaces · Secured by WorkOS AuthKit</span>
              <span>
                <a href="/legal/terms">Terms & UPL</a> · <a href="/legal/privacy">Privacy</a> ·{" "}
                <a href="/legal/security">US ZDR</a> ·{" "}
                <a href="mailto:contact@patentxts.online">contact@patentxts.online</a>
              </span>
            </footer>
          </div>

          <aside className={styles.platePane} aria-label="Patent Studio preview">
            <div className={styles.plateTop}>
              <span>PATENT STUDIO</span>
              <span>PLATE 01 — EVIDENCE</span>
            </div>

            <div className={styles.plateBody}>
              <div className={styles.schematicWrap} aria-hidden="true">
                <svg viewBox="0 0 264 196" fill="none" focusable="false">
                  <path
                    d="M42 138 132 186 222 138M42 106l90 48 90-48M42 74l90 48 90-48"
                    stroke="#a98d55"
                    strokeWidth="1.45"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <path
                    d="m42 74 90-48 90 48-90 48z"
                    fill="#26332a"
                    stroke="#e4bd75"
                    strokeWidth="1.5"
                    strokeLinejoin="round"
                  />
                  <path
                    d="m85 73 47 25 47-25-47-25zM118 74l14 7 14-7-14-7zM132 122v64M42 74v64M222 74v64"
                    stroke="#a98d55"
                    strokeWidth="1"
                    strokeDasharray="2 5"
                    strokeLinecap="round"
                  />
                  <path
                    d="m96 102 36 19 35-18m-35-77 2-11m88 59 17-8"
                    stroke="#deb877"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                  <circle cx="135" cy="12" r="2.75" stroke="#e4bd75" />
                  <circle cx="243" cy="64" r="2.75" stroke="#e4bd75" />
                </svg>
              </div>

              <div className={styles.plateIntro}>
                <p className={styles.plateKicker}>Traceable drafting</p>
                <h2>
                  Every paragraph <em>cites its proof.</em>
                </h2>
              </div>

              <ol className={styles.traceList}>
                <li className={styles.traceCard}>
                  <div className={styles.traceMeta}>
                    <code>C2.E1</code>
                    <span>Claim element</span>
                  </div>
                  <p>“a felt stop”</p>
                </li>
                <li className={styles.traceCard}>
                  <div className={styles.traceMeta}>
                    <code>[0007]</code>
                    <span>Draft paragraph</span>
                  </div>
                  <p>Felt lines the tray edge to stop the moving piece.</p>
                </li>
                <li className={styles.traceCard}>
                  <div className={styles.traceMeta}>
                    <code>S2</code>
                    <span>Approved record</span>
                  </div>
                  <p>Verified before editable DOCX export.</p>
                </li>
              </ol>
            </div>

            <div className={styles.plateFoot}>
              <span>CLAIM → DRAFT → SOURCE</span>
              <span>FOR HUMAN REVIEW</span>
            </div>
          </aside>
        </section>
      </main>
    </div>
  );
}
