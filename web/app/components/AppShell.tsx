"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import type { UserIdentity } from "../../src/access";
import type { RuntimeStatus } from "../../src/matter-workflows";
import { signInPath, signUpPath } from "../../src/studio-paths";
import { userDisplayName, userInitials } from "../studio-shell";

const navItems = [
  { href: "/workspace", label: "Matters" },
  { href: "/docket", label: "Docket" },
  { href: "/search", label: "Search Sandbox" },
  { href: "/compliance", label: "Compliance" },
  { href: "/settings/organization", label: "Org & Settings" },
] as const;

const legalLinks = [
  { href: "/legal/privacy", label: "Privacy" },
  { href: "/legal/terms", label: "Terms & UPL" },
  { href: "/legal/dpa", label: "DPA" },
  { href: "/legal/security", label: "US ZDR & Security" },
  { href: "/legal/subprocessors", label: "Subprocessors" },
  { href: "/public-references", label: "Public References" },
] as const;

export function AppShell({
  user,
  runtime: initialRuntime,
  narrow = false,
  children,
}: {
  user?: UserIdentity | null;
  runtime?: RuntimeStatus | null;
  narrow?: boolean;
  children: ReactNode;
}) {
  const pathname = usePathname() || "/";
  const [menuOpen, setMenuOpen] = useState(false);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(initialRuntime ?? null);

  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  useEffect(() => {
    if (initialRuntime) return;
    let active = true;
    fetch("/api/runtime/status")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: RuntimeStatus | null) => {
        if (active && data) setRuntime(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [initialRuntime]);

  const isSynthetic = runtime?.syntheticDemo === true;
  const unavailable = runtime?.engineMode === "unavailable";
  const providerLabel = unavailable
    ? "Drafting engine unavailable"
    : isSynthetic ? "Synthetic Demo Mode"
      : runtime?.engineMode === "vercel_gateway_zdr" ? "Vercel AI Gateway configured" : "OpenRouter configured";

  return (
    <div className="ps-shell">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      {runtime && (
        <div
          className="ps-runtime-bar"
          data-mode={isSynthetic || unavailable ? "synthetic" : "zdr"}
          role="region"
          aria-label="Drafting engine status"
        >
          <div className="ps-runtime-inner">
            <div className="ps-runtime-lead">
              <span className={isSynthetic || unavailable ? "ps-badge ps-badge-demo" : "ps-badge ps-badge-info"}>
                {providerLabel}
              </span>
              <span>
                {unavailable
                  ? "The drafting provider requires configuration. You can still review saved matters."
                  : isSynthetic
                    ? "Practice with fictional invention data. Generated documents are for workflow review only."
                    : "Confidential inference requires verified US-only retention terms and explicit release approval. All drafts require human review."}
              </span>
            </div>
            <Link href="/legal/security" style={{ color: "inherit", fontWeight: 600 }}>
              ZDR & Security
            </Link>
          </div>
        </div>
      )}

      <header className="ps-topbar">
        <div className="ps-topbar-inner">
          <Link href={user ? "/workspace" : "/"} className="ps-brand" aria-label="Patent Studio home">
            <img src="/studio-mark.svg" alt="" width={32} height={32} />
            <span>
              Patent <span className="ps-brand-accent">Studio</span>
            </span>
          </Link>

          {user && (
            <nav className="ps-nav" aria-label="Primary navigation">
              {navItems.map((item) => {
                const active =
                  pathname === item.href ||
                  (item.href === "/workspace" && pathname.startsWith("/matters/")) ||
                  (item.href !== "/workspace" && pathname.startsWith(`${item.href}/`));
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className="ps-nav-link"
                    aria-current={active ? "page" : undefined}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>
          )}

          <div className="ps-topbar-actions">
            {user ? (
              <>
                <span className="ps-user-pill" title={user.email}>
                  <span className="ps-user-avatar" aria-hidden="true">
                    {userInitials(user)}
                  </span>
                  <span>{userDisplayName(user)}</span>
                </span>
                <Link href="/onboarding" className="ps-btn ps-btn-sm ps-btn-ghost ps-topbar-desktop-only">
                  Setup
                </Link>
                <a href="/sign-out" className="ps-btn ps-btn-sm ps-topbar-desktop-only">
                  Sign out
                </a>
                <button
                  type="button"
                  className="ps-mobile-toggle"
                  aria-expanded={menuOpen}
                  aria-controls="ps-mobile-nav"
                  onClick={() => setMenuOpen((prev) => !prev)}
                >
                  {menuOpen ? "Close" : "Menu"}
                </button>
              </>
            ) : (
              <>
                <Link href="/legal/security" className="ps-nav-link">
                  Security
                </Link>
                <a href={signInPath()} className="ps-btn ps-btn-sm">
                  Sign in
                </a>
                <a href={signUpPath()} className="ps-btn ps-btn-sm ps-btn-primary">
                  Get started
                </a>
              </>
            )}
          </div>
        </div>

        {user && menuOpen && (
          <nav id="ps-mobile-nav" className="ps-mobile-drawer" aria-label="Mobile navigation">
            {navItems.map((item) => {
              const active =
                pathname === item.href ||
                (item.href === "/workspace" && pathname.startsWith("/matters/")) ||
                (item.href !== "/workspace" && pathname.startsWith(`${item.href}/`));
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setMenuOpen(false)}
                >
                  {item.label}
                </Link>
              );
            })}
            <Link href="/onboarding" onClick={() => setMenuOpen(false)}>
              Guided Setup & Policies
            </Link>
            <a href="/sign-out" onClick={() => setMenuOpen(false)}>
              Sign out ({user.email})
            </a>
          </nav>
        )}
      </header>

      <main id="main-content" className={narrow ? "ps-main ps-main-narrow" : "ps-main"}>
        {children}
      </main>

      <footer className="ps-footer">
        <div className="ps-footer-inner">
          <div className="ps-footer-row">
            <strong>Patent Studio — Evidence-grounded drafting for human review.</strong>
            <nav className="ps-footer-links" aria-label="Legal and compliance links">
              {legalLinks.map((item) => (
                <Link key={item.href} href={item.href}>
                  {item.label}
                </Link>
              ))}
            </nav>
          </div>
          <div className="ps-footer-row">
            <span>
              Not legal advice. Patent Studio never auto-signs, never inserts S-signatures or DSC, and never auto-files with patent offices.
            </span>
            <a href="mailto:contact@patentxts.online">contact@patentxts.online</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
