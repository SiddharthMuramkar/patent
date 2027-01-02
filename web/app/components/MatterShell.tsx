"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import type { UserIdentity } from "../../src/access";
import type { RuntimeStatus } from "../../src/matter-workflows";
import { AppShell } from "./AppShell";

export type MatterSectionKey =
  | "compliance"
  | "disclosure"
  | "claims"
  | "draft"
  | "drawings"
  | "packages"
  | "ids"
  | "profiles"
  | "docket"
  | "governance"
  | "word";

const primaryStages: Array<{ key: MatterSectionKey; num: number; label: string; slug: string }> = [
  { key: "compliance", num: 1, label: "Compliance & FFL", slug: "compliance" },
  { key: "disclosure", num: 2, label: "Disclosure & KG", slug: "disclosure" },
  { key: "claims", num: 3, label: "Claims & Freeze", slug: "claims" },
  { key: "draft", num: 4, label: "Draft & Review", slug: "draft" },
  { key: "drawings", num: 5, label: "Drawings", slug: "drawings" },
  { key: "packages", num: 6, label: "Filing Packages", slug: "packages" },
];

const secondaryTabs: Array<{ key: MatterSectionKey; label: string; slug: string }> = [
  { key: "ids", label: "IDS & Form 3", slug: "ids" },
  { key: "profiles", label: "Int'l Profiles (PCT/EPO/Asia)", slug: "profiles" },
  { key: "docket", label: "Matter Docket", slug: "docket" },
  { key: "governance", label: "Governance & Security", slug: "governance" },
  { key: "word", label: "Word Add-in", slug: "word" },
];

export function MatterShell({
  matterId,
  matterTitle,
  isSample = false,
  active,
  user,
  runtime,
  children,
}: {
  matterId: string;
  matterTitle: string;
  isSample?: boolean;
  active: MatterSectionKey;
  user: UserIdentity;
  runtime: RuntimeStatus;
  children: ReactNode;
}) {
  return (
    <AppShell user={user} runtime={runtime}>
      <div className="ps-stack-lg">
        <div className="ps-stack-sm">
          <div className="ps-row-between">
            <nav aria-label="Breadcrumb" className="ps-row ps-small ps-muted">
              <Link href="/workspace">Matters</Link>
              <span aria-hidden="true">/</span>
              <strong style={{ color: "var(--ink)" }}>{matterTitle}</strong>
              {isSample && <span className="ps-badge ps-badge-demo">Practice sample</span>}
            </nav>
            <Link href="/workspace" className="ps-btn ps-btn-sm">
              ← All Matters
            </Link>
          </div>

          <nav className="ps-stepper" aria-label="6-stage patent drafting workflow">
            {primaryStages.map((stage) => (
              <Link
                key={stage.key}
                href={`/matters/${matterId}/${stage.slug}`}
                className="ps-step"
                aria-current={active === stage.key ? "step" : undefined}
              >
                <span className="ps-step-num">{stage.num}</span>
                <span>{stage.label}</span>
              </Link>
            ))}
          </nav>

          <nav className="ps-tabs" aria-label="Additional matter tools">
            {secondaryTabs.map((tab) => (
              <Link
                key={tab.key}
                href={`/matters/${matterId}/${tab.slug}`}
                className="ps-tab"
                aria-current={active === tab.key ? "page" : undefined}
              >
                {tab.label}
              </Link>
            ))}
          </nav>
        </div>

        {children}
      </div>
    </AppShell>
  );
}
