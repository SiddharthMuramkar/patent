import type { Metadata } from "next";
import Image from "next/image";
import landing from "../landing.module.css";
import styles from "./privacy.module.css";

export const metadata: Metadata = {
  title: "Privacy policy · Patent Studio",
  description: "What Patent Studio collects, why, who processes it, and how to have it deleted.",
  alternates: { canonical: "/privacy" },
};

const contact = <a href="mailto:contact@patentxts.online">contact@patentxts.online</a>;

export default function PrivacyPage() {
  return (
    <div className={landing.landing}>
      <a className="skip-link" href="#privacy-title">Skip to policy</a>
      <header className={landing.header}>
        <div className={styles.headerInner}>
          <a className={landing.brand} href="/" aria-label="Patent Studio home">
            <Image src="/studio-mark.svg" alt="" width={39} height={39} unoptimized />
            <span>Patent<span className={landing.brandAccent}>Studio</span></span>
          </a>
        </div>
      </header>

      <main className={styles.policy}>
        <h1 id="privacy-title">Privacy policy</h1>
        <p className={styles.updated}>Last updated <time dateTime="2026-12-27">27 December 2026</time></p>
        <p>This policy covers patentxts.online (“Patent Studio”). Questions and requests go to {contact}.</p>

        <h2>What we collect</h2>
        <ul>
          <li><strong>Account details.</strong> Your email address, whether it is verified, and your name and profile photo if you or your sign-in provider supply them.</li>
          <li><strong>What you put in your workspace.</strong> Titles, claims, notes, drawings and answers you submit, and the drafts and Word files made from them. The workspace accepts fictional examples only. Do not enter real or unpublished invention material.</li>
          <li><strong>Technical records.</strong> Our hosting and sign-in providers log details such as IP address, browser type and request times to run and protect the service.</li>
          <li><strong>Messages.</strong> Anything you send us by email.</li>
        </ul>

        <h2>If you sign in with Google</h2>
        <p>We ask Google only for your email address and basic profile (name and photo). We use them to create your account, sign you in and show who is signed in. We do not ask for access to your Gmail, Drive, contacts or calendar.</p>
        <p>We do not sell Google user data, use it for advertising, or use it to train AI models. Patent Studio’s use of information received from Google APIs follows the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including its Limited Use requirements.</p>

        <h2>How we use it</h2>
        <p>To run your account and workspace, prepare the drafts you request, keep the service secure, and answer you. We do not sell personal data, show ads, or use analytics or advertising trackers.</p>
        <p>Drafting on this site does not currently send your material to an AI provider. We will update this policy before that changes.</p>

        <h2>Who processes it for us</h2>
        <ul>
          <li><strong>WorkOS</strong> handles sign-in and stores account details.</li>
          <li><strong>Vercel</strong> hosts the site.</li>
          <li><strong>Neon</strong> hosts the database that holds workspace material.</li>
          <li><strong>Google</strong> handles sign-in if you choose it.</li>
        </ul>
        <p>These companies may process data outside your country. We may also disclose data if the law requires it.</p>

        <h2>Cookies</h2>
        <p>We use only the cookies needed to sign you in and keep you signed in. Signing out ends your session.</p>

        <h2>How long we keep it</h2>
        <p>We keep your account and workspace material until you ask us to delete it. It is not deleted automatically, and signing out does not delete it. Provider logs and backups may last a little longer under each provider’s own schedule.</p>

        <h2>Your choices</h2>
        <p>Email {contact} from your account’s address to get a copy of your data, correct it, or have your account and workspace deleted. You can also remove Patent Studio’s access in your <a href="https://myaccount.google.com/connections">Google Account settings</a>. That stops future Google sign-in but does not delete what is already stored here.</p>

        <h2>Changes</h2>
        <p>If we change this policy, we will post the new version here and update the date above.</p>
      </main>
    </div>
  );
}
