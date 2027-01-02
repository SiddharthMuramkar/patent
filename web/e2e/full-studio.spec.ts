import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const BASE_URL = process.env.PATENT_E2E_BASE_URL || "http://127.0.0.1:3429";
const E2E_SECRET = process.env.PATENT_E2E_TEST_AUTH_SECRET || "";
const SHOT_DIR = process.env.PATENT_E2E_SCREENSHOT_DIR || "";

function signSession(user: {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  orgId?: string;
  orgRole?: string;
  orgName?: string;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({
      aud: "patent-e2e-session",
      sub: user.id,
      email: user.email,
      emailVerified: true,
      firstName: user.firstName,
      lastName: user.lastName,
      ...(user.orgId ? { orgId: user.orgId } : {}),
      ...(user.orgRole ? { orgRole: user.orgRole } : {}),
      ...(user.orgName ? { orgName: user.orgName } : {}),
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  ).toString("base64url");
  const sig = createHmac("sha256", E2E_SECRET).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
}

async function assertAccessibleAndClean(page: Page, shotName?: string): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow, `${shotName ?? page.url()} should have zero horizontal overflow`).toBe(false);

  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(
    axe.violations.map((v) => `${v.id}(${v.impact}): ${v.help}`),
    `${shotName ?? page.url()} must have 0 WCAG 2.1 A/AA violations`,
  ).toEqual([]);

  if (SHOT_DIR && shotName) {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(SHOT_DIR, `${shotName}.png`), fullPage: true });
  }
}

test.describe("Patent Studio Full End-to-End Platform Journey", () => {
  test("Public surfaces: Landing, Sign-in (bfcache-safe), /privacy 308, LegalShell across desktop/tablet/mobile", async ({
    browser,
  }) => {
    const redir = await fetch(`${BASE_URL}/privacy`, { redirect: "manual" });
    expect(redir.status).toBe(308);
    expect(String(redir.headers.get("location"))).toMatch(/\/legal\/privacy$/);

    const viewports = [
      { name: "desktop", width: 1440, height: 900 },
      { name: "tablet", width: 768, height: 1024 },
      { name: "mobile", width: 375, height: 812 },
    ];
    for (const vp of viewports) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
      });

      await page.goto(`${BASE_URL}/`, { waitUntil: "load" });
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await assertAccessibleAndClean(page, `public-landing-${vp.name}`);

      await page.goto(`${BASE_URL}/sign-in`, { waitUntil: "load" });
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await assertAccessibleAndClean(page, `public-signin-${vp.name}`);

      await page.goto(`${BASE_URL}/legal/privacy`, { waitUntil: "load" });
      await expect(page.getByRole("heading", { level: 1, name: /Privacy Policy/i })).toBeVisible();
      await assertAccessibleAndClean(page, `public-legal-privacy-${vp.name}`);

      expect(errors).toEqual([]);
      await ctx.close();
    }
  });

  test("Complete 6-stage drafting journey + real PDF/A-1b, DOCX, ICS downloads + Search, IDS, Profiles, Docket, Governance, Word Add-in & Org Settings", async ({
    browser,
  }) => {
    const cookieVal = signSession({
      id: "user_e2e_founder",
      email: "founder@patentxts.online",
      firstName: "Asha",
      lastName: "Rao",
    });
    const cookieHeader = `ps_e2e_session=${cookieVal}`;

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addCookies([{ name: "ps_e2e_session", value: cookieVal, url: BASE_URL }]);
    const page = await ctx.newPage();

    const pageErrors: string[] = [];
    const unexpectedConsoleErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") {
        // Ignore the deliberate 422 from testing scrubber rejection in the Search Sandbox
        const txt = m.text();
        if (!txt.includes("status of 422")) unexpectedConsoleErrors.push(txt);
      }
    });

    // 1. Workspace empty -> Guided Onboarding Steps 1 -> 2 -> 3 -> Sample Matter
    await page.goto(`${BASE_URL}/workspace`, { waitUntil: "load" });
    await expect(page.getByRole("link", { name: /Start 3-Step Guided Setup/i })).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-01-workspace-empty-desktop");

    await page.getByRole("link", { name: /Start 3-Step Guided Setup/i }).click();
    await page.waitForURL(/\/onboarding/);
    await assertAccessibleAndClean(page, "e2e-02-onboarding-desktop");
    await page.getByRole("button", { name: /Save Jurisdiction/i }).click();
    await expect(page.getByText(/Mandatory Compliance Acknowledgments/i)).toBeVisible();
    await page.getByRole("checkbox").first().check();
    await page.getByRole("button", { name: /Record Acknowledgments/i }).click();
    await expect(page.getByText(/Option A — Try Guided Sample Matter/i)).toBeVisible();
    await page.getByRole("button", { name: /Create Sample Matter/i }).click();

    await page.waitForURL(/\/matters\/[0-9a-f-]+\/compliance/);
    const matterId = page.url().match(/\/matters\/([0-9a-f-]+)\//)![1];

    // 2. Stage 1 Compliance
    await page.getByRole("button", { name: /Save Declarations & Evaluate Gate/i }).click();
    await expect(page.getByText(/Cleared · Ready for Drafting/i)).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-03-stage1-compliance-desktop");

    // 3. Stage 2 Disclosure & KG (real Python worker)
    await page.goto(`${BASE_URL}/matters/${matterId}/disclosure`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Extract Knowledge Graph \(Worker\)/i }).click();
    await expect(page.getByText(/Knowledge Graph extracted with span anchors/i)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/KG\.N0001/).first()).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-04-stage2-disclosure-desktop");

    // 4. Stage 3 Claims & Freeze
    await page.goto(`${BASE_URL}/matters/${matterId}/claims`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Generate Grounded Claim Tree/i }).click();
    await expect(page.getByText(/Generated fee-aware claim tree/i)).toBeVisible();
    await page.getByRole("checkbox", { name: /I confirm that I have reviewed/i }).check();
    await page.getByRole("button", { name: /Freeze Claims Permanently/i }).click();
    await expect(page.getByText(/Claims Frozen/i).first()).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-05-stage3-claims-desktop");

    // 5. Stage 4 Grounded Draft & 5-Axis Review (real Python worker + numeric rubric scores + Provenance Inspector + Inline Edit)
    await page.goto(`${BASE_URL}/matters/${matterId}/draft`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Generate Grounded Draft \(Worker\)/i }).click();
    await expect(page.getByText(/Grounded specification assembled and verified/i)).toBeVisible({ timeout: 35_000 });
    await expect(page.getByText(/\[0001\]/).first()).toBeVisible();
    // Verify real cross-family two-judge numeric scores & PASS verdict (not "evaluated" fallback or CROSS_FAMILY_VIOLATION!)
    const scorecard = page.getByRole("complementary", { name: /Verification scorecard and findings/i });
    await expect(scorecard.getByText(/PASS/i).first()).toBeVisible();
    await expect(scorecard.getByText(/2 judges/).first()).toBeVisible();
    await expect(scorecard.getByText(/0\.\d{2}/).first()).toBeVisible();
    await expect(scorecard.getByText(/^evaluated$/i)).toHaveCount(0);
    await page.getByRole("button", { name: /Source: KG\./i }).first().click();
    await expect(page.getByText(/Provenance Inspector/i)).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-06-stage4-draft-desktop");

    await page.getByRole("button", { name: /Edit Slot/i }).first().click();
    await page.getByRole("button", { name: /Save Grounded Edit/i }).click();
    await expect(page.getByText(/Claim Freeze remained intact/i)).toBeVisible();
    // Inline edits create a fresh verification run for the exact revision.
    await expect.poll(async () => {
      const r = await fetch(`${BASE_URL}/api/tenancy/matters/${matterId}/draft`, { headers: { cookie: cookieHeader } });
      const data = await r.json();
      return data.latestReport?.verdict;
    }, { timeout: 35_000 }).toBe("PASS");

    // 6. Stage 5 Formal Drawings (real Track A PDF/A-1b download + real component labels in Reference Numeral Registry!)
    await page.goto(`${BASE_URL}/matters/${matterId}/drawings`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Render Track A PDF\/A-1b Figure/i }).click();
    await expect(page.getByText(/Rendered Track A Revision #1/i)).toBeVisible({ timeout: 25_000 });
    const refTable = page.getByRole("region", { name: /Reference numeral registry/i });
    await expect(refTable.getByText("Feed Ramp")).toBeVisible();
    await expect(refTable.getByText("Optical Sensor")).toBeVisible();
    await expect(refTable.getByText("Diverter Valve")).toBeVisible();
    await expect(refTable.getByText("Felt Stop")).toBeVisible();
    const pdfHref = await page.getByRole("link", { name: /Download PDF\/A-1b/i }).first().getAttribute("href");
    const pdfRes = await fetch(`${BASE_URL}${pdfHref}`, { headers: { cookie: cookieHeader } });
    expect(pdfRes.status).toBe(200);
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    await assertAccessibleAndClean(page, "e2e-07-stage5-drawings-desktop");

    // 7. Stage 6 Filing Packages (real worker + real filing_clean.docx ZIP containing word/document.xml + human lifecycle transition)
    await page.goto(`${BASE_URL}/matters/${matterId}/packages`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Generate Filing Package \(Worker\)/i }).click();
    await expect(page.getByText(/Generated US_UTILITY package/i)).toBeVisible({ timeout: 35_000 });
    await expect(page.locator('a[href*="filing_clean.docx"]').first()).toBeVisible();
    const docxLinks = await page.locator('a[href*=".docx"]').all();
    expect(docxLinks.length).toBeGreaterThanOrEqual(1);
    for (const link of docxLinks) {
      const href = await link.getAttribute("href");
      const r = await fetch(`${BASE_URL}${href}`, { headers: { cookie: cookieHeader } });
      expect(r.status).toBe(200);
      const buf = Buffer.from(await r.arrayBuffer());
      expect(buf[0]).toBe(0x50); // 'P'
      expect(buf[1]).toBe(0x4b); // 'K'
      expect(buf.includes("word/document.xml")).toBe(true);
    }
    const moveBtn = page.getByRole("button", { name: /Move to Draft/i });
    if (await moveBtn.isVisible().catch(() => false)) {
      await moveBtn.click();
    }
    await page.getByRole("button", { name: /Mark Ready for Human Signature/i }).click();
    await expect(page.getByText(/ready_for_human_signature/i).first()).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-08-stage6-packages-desktop");

    // 8. IDS (reference + India Form 3 counterpart), Profiles, Matter Docket (family + app + event + armed deadline + satisfy), Global Docket (.ics), Governance (hold + DEK + deletion grace + cancel), Word Add-in (non-empty JWT), Search Sandbox (scrub + EPO OPS approve + INPASS link), Org Settings
    await page.goto(`${BASE_URL}/matters/${matterId}/ids`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Promote to IDS Ledger/i }).click();
    await expect(page.getByText(/US-2024-0198421-A1/).first()).toBeVisible();
    await page.getByRole("button", { name: /Record Form 3 Counterpart/i }).click();
    await expect(page.getByText(/EP26154321\.0/).first()).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-09-ids-desktop");

    await page.goto(`${BASE_URL}/matters/${matterId}/profiles`, { waitUntil: "load" });
    await assertAccessibleAndClean(page, "e2e-10-profiles-desktop");

    await page.goto(`${BASE_URL}/matters/${matterId}/docket`, { waitUntil: "load" });
    const filingDate = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await page.getByLabel(/Family Reference/i).fill("FAM-E2E-001");
    await page.getByRole("button", { name: /Create Family/i }).click();
    await expect(page.getByText(/Created patent family/i)).toBeVisible();
    await page.getByLabel(/Application Number/i).fill("18/123,456");
    await page.getByLabel(/Filing Date/i).fill(filingDate);
    await page.getByRole("button", { name: /Register Application/i }).click();
    await expect(page.getByText(/Registered US application/i)).toBeVisible();
    await page.getByLabel(/Event \/ Mail Date/i).fill(filingDate);
    await page.getByLabel(/Official Receipt Reference/i).fill("synthetic-filing-receipt-e2e");
    await page.getByRole("button", { name: /Record Event & Arm Deadlines/i }).click();
    await expect(page.getByText(/us\.ids\.initial/i).first()).toBeVisible();
    await page.getByRole("button", { name: /Mark Satisfied/i }).first().click();
    await expect(page.getByText(/Marked us\.ids\.initial satisfied/i)).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-11-matter-docket-desktop");

    await page.goto(`${BASE_URL}/docket`, { waitUntil: "load" });
    const icsRes = await fetch(`${BASE_URL}/api/docket/ics`, { headers: { cookie: cookieHeader } });
    expect(icsRes.status).toBe(200);
    expect(await icsRes.text()).toContain("BEGIN:VCALENDAR");
    await assertAccessibleAndClean(page, "e2e-12-global-docket-desktop");

    await page.goto(`${BASE_URL}/matters/${matterId}/governance`, { waitUntil: "load" });
    await expect(page.getByText(/Hosted Inference Disclosure Authorization/i)).toBeVisible();
    await expect(page.getByText(/Local Synthetic Mode Active/i)).toBeVisible();
    const dekStat = page.locator(".ps-stat", { hasText: "Split-Key DEK Versions" }).locator(".ps-stat-value");
    await expect(dekStat).toHaveText("1");
    await page.getByRole("button", { name: /Activate Litigation Hold/i }).click();
    await expect(page.getByText(/ACTIVE — PURGE HALTED/i)).toBeVisible();
    await page.getByRole("button", { name: /Release Litigation Hold/i }).click();
    await expect(page.getByText(/No Active Hold/i)).toBeVisible();
    await page.getByRole("button", { name: /Rotate Matter DEK/i }).click();
    await expect(page.getByText(/Split-key Matter DEK rotated cleanly/i)).toBeVisible();
    await expect(dekStat).toHaveText("2");
    const rotatedUploadsRes = await fetch(`${BASE_URL}/api/tenancy/matters/${matterId}/uploads`, {
      headers: { cookie: cookieHeader },
    });
    expect(rotatedUploadsRes.status).toBe(200);
    const rotatedUploadsJson = (await rotatedUploadsRes.json()) as { uploads: Array<{ previewText: string | null }> };
    expect(rotatedUploadsJson.uploads.length).toBeGreaterThanOrEqual(1);
    expect(rotatedUploadsJson.uploads[0]?.previewText).toBeTruthy();
    await page.getByRole("button", { name: /Request 7-Day Deletion Grace/i }).click();
    await expect(page.getByText(/pending_deletion/i)).toBeVisible();
    await page.getByRole("button", { name: /Cancel Deletion Grace/i }).click();
    await expect(page.getByText(/matter returned to active status/i)).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-13-governance-desktop");

    await page.goto(`${BASE_URL}/matters/${matterId}/word`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Mint Short-Lived Bearer Token/i }).click();
    await expect(page.getByText(/Token Ready/i)).toBeVisible();
    await expect(page.locator("code", { hasText: /^eyJ/ })).toBeVisible();
    await page.getByRole("button", { name: /Issue Working Copy from Studio Draft/i }).first().click();
    await expect(page.getByText(/Issued anchored word_review\.docx working copy/i)).toBeVisible();
    const wcHref = await page.getByRole("link", { name: /Download word_review\.docx/i }).first().getAttribute("href");
    expect(wcHref).toBeTruthy();
    const wcRes = await fetch(`${BASE_URL}${wcHref}`, { headers: { cookie: cookieHeader } });
    expect(wcRes.status).toBe(200);
    const wcBuf = Buffer.from(await wcRes.arrayBuffer());
    expect(wcBuf[0]).toBe(0x50);
    expect(wcBuf[1]).toBe(0x4b);
    const watermarkCheck = execFileSync(
      "python3",
      [
        "-c",
        "import io,sys,zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert 'word/document.xml' in z.namelist(); xml=''.join(z.read(n).decode('utf-8','ignore') for n in z.namelist() if n.startswith('word/') and n.endswith('.xml')); assert 'REVIEW' in xml and 'NOT FOR FILING' in xml, 'Missing review watermark'; print('ok')",
      ],
      { input: wcBuf, encoding: "utf8" },
    );
    expect(watermarkCheck.trim()).toBe("ok");
    await assertAccessibleAndClean(page, "e2e-14-word-addin-desktop");

    await page.goto(`${BASE_URL}/search`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Start Isolated Search Session/i }).click();
    await expect(page.getByText(/Search Session Active/i)).toBeVisible();
    await page.getByRole("button", { name: /Test Scrubber Rejection/i }).click();
    await page.getByRole("button", { name: /Scrub & Stage Query/i }).click();
    await expect(page.getByText(/Scrubber Rejected/i)).toBeVisible();
    await page.getByRole("button", { name: /Reset Safe Terms/i }).click();
    await page.getByRole("button", { name: /Scrub & Stage Query/i }).click();
    await expect(page.getByText(/Scrubber PASSED/i)).toBeVisible();
    await page.getByRole("button", { name: /Approve EPO OPS Dispatch/i }).click();
    await expect(page.getByText(/Explicit payload\/endpoint\/residency approval recorded/i)).toBeVisible();
    await page.getByRole("button", { name: /Get Official INPASS Portal Link/i }).click();
    await expect(page.getByText(/iprsearch\.ipindia\.gov\.in/i)).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-15-search-sandbox-desktop");

    await page.goto(`${BASE_URL}/settings/organization`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Save Spend Ceiling/i }).click();
    await expect(page.getByText(/Updated monthly spend ceiling/i)).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-16-org-settings-desktop");

    // 9. Populated workspace & Responsive Tablet + Mobile checks on key workspace/studio screens
    await page.goto(`${BASE_URL}/workspace`, { waitUntil: "load" });
    await expect(page.getByText(/Tabletop Lunar Regolith Optical Sorter/i).first()).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-17-workspace-populated-desktop");

    for (const vp of [
      { name: "tablet", width: 768, height: 1024 },
      { name: "mobile", width: 375, height: 812 },
    ]) {
      const rCtx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      await rCtx.addCookies([{ name: "ps_e2e_session", value: cookieVal, url: BASE_URL }]);
      const rPage = await rCtx.newPage();
      await rPage.goto(`${BASE_URL}/workspace`, { waitUntil: "load" });
      await expect(rPage.getByText(/Tabletop Lunar Regolith Optical Sorter/i).first()).toBeVisible();
      await assertAccessibleAndClean(rPage, `e2e-workspace-${vp.name}`);

      await rPage.goto(`${BASE_URL}/matters/${matterId}/draft`, { waitUntil: "load" });
      await expect(rPage.getByText(/\[0001\]/).first()).toBeVisible();
      await assertAccessibleAndClean(rPage, `e2e-stage4-draft-${vp.name}`);
      await rCtx.close();
    }

    expect(pageErrors, "Zero uncaught page errors").toEqual([]);
    expect(unexpectedConsoleErrors, "Zero unexpected console errors").toEqual([]);
    await ctx.close();
  });

  test("Mode B Firm UI journey: Client Authority onboarding, Verified Practitioner, Ethical Wall enforcement, and Two-Person Litigation Hold release", async ({
    browser,
  }) => {
    const firmOrgId = "org_e2e_firm_01";
    const ownerCookie = signSession({
      id: "user_firm_owner_1",
      email: "partner@firm-e2e.example",
      firstName: "Priya",
      lastName: "Menon",
      orgId: firmOrgId,
      orgRole: "tenant_owner",
      orgName: "Menon IP LLP",
    });
    const secondAdminCookie = signSession({
      id: "user_firm_admin_2",
      email: "counsel2@firm-e2e.example",
      firstName: "David",
      lastName: "Chen",
      orgId: firmOrgId,
      orgRole: "tenant_admin",
      orgName: "Menon IP LLP",
    });
    const firstAdminCookie = signSession({
      id: "user_firm_admin_1",
      email: "counsel1@firm-e2e.example",
      firstName: "Anika",
      lastName: "Patel",
      orgId: firmOrgId,
      orgRole: "tenant_admin",
      orgName: "Menon IP LLP",
    });
    const screenedUserCookie = signSession({
      id: "user_firm_screened_3",
      email: "associate@firm-e2e.example",
      firstName: "Alex",
      lastName: "Kim",
      orgId: firmOrgId,
      orgRole: "member",
      orgName: "Menon IP LLP",
    });

    // Provision two independent admins and the screened user.
    const ctxAdmin1 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctxAdmin1.addCookies([{ name: "ps_e2e_session", value: firstAdminCookie, url: BASE_URL }]);
    const pageAdmin1 = await ctxAdmin1.newPage();
    await pageAdmin1.goto(`${BASE_URL}/workspace`, { waitUntil: "load" });
    const ctxAdmin2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctxAdmin2.addCookies([{ name: "ps_e2e_session", value: secondAdminCookie, url: BASE_URL }]);
    const pageAdmin2 = await ctxAdmin2.newPage();
    await pageAdmin2.goto(`${BASE_URL}/workspace`, { waitUntil: "load" });

    const ctxScreened = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctxScreened.addCookies([{ name: "ps_e2e_session", value: screenedUserCookie, url: BASE_URL }]);
    const pageScreened = await ctxScreened.newPage();
    await pageScreened.goto(`${BASE_URL}/workspace`, { waitUntil: "load" });

    // 1. Mode B Firm Owner onboarding (includes UPL + Mode B Client Authority & ABA 512 attestation)
    const ctxOwner = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctxOwner.addCookies([{ name: "ps_e2e_session", value: ownerCookie, url: BASE_URL }]);
    const page = await ctxOwner.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await page.goto(`${BASE_URL}/onboarding`, { waitUntil: "load" });
    await expect(page.getByText(/Mode B · Firm Organization/i)).toBeVisible();
    await page.getByRole("button", { name: /Save Jurisdiction/i }).click();
    await expect(page.getByText(/Mandatory Compliance Acknowledgments/i)).toBeVisible();
    const checkboxes = await page.getByRole("checkbox").all();
    expect(checkboxes.length).toBeGreaterThanOrEqual(2); // UPL + Mode B Client Authority
    for (const cb of checkboxes) {
      await cb.check();
    }
    await page.getByRole("button", { name: /Record Acknowledgments/i }).click();
    await expect(page.getByText(/Option A — Try Guided Sample Matter/i)).toBeVisible();
    await page.getByRole("button", { name: /Create Sample Matter/i }).click();
    await page.waitForURL(/\/matters\/[0-9a-f-]+\/compliance/);
    const firmMatterId = page.url().match(/\/matters\/([0-9a-f-]+)\//)![1];

    // 2. Register Verified Practitioner in Org Settings
    await page.goto(`${BASE_URL}/settings/organization`, { waitUntil: "load" });
    await expect(page.getByText(/Mode B Firm/i)).toBeVisible();
    await page.getByLabel(/Practitioner User ID/i).fill("user_firm_owner_1");
    await page.getByRole("button", { name: /Register Verified Practitioner/i }).click();
    await expect(page.getByRole("cell", { name: "84,219" })).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-modeb-org-settings-desktop");

    // 3. Governance: Add member -> Enforce Ethical Wall -> Confirm screened user blocked (404)
    await page.goto(`${BASE_URL}/matters/${firmMatterId}/governance`, { waitUntil: "load" });
    await page.getByLabel(/Add Collaborator User ID/i).fill("user_firm_admin_1");
    await page.getByRole("button", { name: /Add Matter Member/i }).click();
    await expect(page.getByText("user_firm_admin_1").first()).toBeVisible();
    await page.getByLabel(/Add Collaborator User ID/i).fill("user_firm_admin_2");
    await page.getByRole("button", { name: /Add Matter Member/i }).click();
    await expect(page.getByText("user_firm_admin_2").first()).toBeVisible();

    await page.getByLabel(/User ID to Screen/i).fill("user_firm_screened_3");
    await page.getByRole("button", { name: /Enforce Ethical Wall/i }).click();
    await expect(page.getByRole("region", { name: /Active ethical wall blocks/i }).getByText("user_firm_screened_3")).toBeVisible();

    const blockedProbe = await fetch(`${BASE_URL}/api/tenancy/matters/${firmMatterId}/governance`, {
      headers: { cookie: `ps_e2e_session=${screenedUserCookie}` },
    });
    expect(blockedProbe.status).toBe(404);

    // Mode B litigation holds require two distinct authorized firm administrators.
    await pageAdmin1.goto(`${BASE_URL}/matters/${firmMatterId}/governance`, { waitUntil: "load" });
    await pageAdmin1.getByRole("button", { name: /Activate Litigation Hold/i }).click();
    await expect(pageAdmin1.getByText(/ACTIVE — PURGE HALTED/i)).toBeVisible();
    await pageAdmin1.getByRole("button", { name: /Release Litigation Hold/i }).click();
    await expect(pageAdmin1.getByText(/second authorized firm approver must confirm/i)).toBeVisible();
    await assertAccessibleAndClean(pageAdmin1, "e2e-modeb-governance-desktop");

    // Second admin confirms release via UI
    await pageAdmin2.goto(`${BASE_URL}/matters/${firmMatterId}/governance`, { waitUntil: "load" });
    await expect(pageAdmin2.getByText(/ACTIVE — PURGE HALTED/i)).toBeVisible();
    await pageAdmin2.getByRole("button", { name: /Release Litigation Hold/i }).click();
    await expect(pageAdmin2.getByText(/No Active Hold/i)).toBeVisible();

    expect(errors).toEqual([]);
    await ctxOwner.close();
    await ctxAdmin1.close();
    await ctxAdmin2.close();
    await ctxScreened.close();
  });

  test("Custom Matter Regression: zero auto-seeded uploads/evidence and blank compliance defaults", async ({
    browser,
  }) => {
    const cookieVal = signSession({
      id: "user_e2e_custom_matter",
      email: "custom@patentxts.online",
      firstName: "Neha",
      lastName: "Kulkarni",
    });
    const cookieHeader = `ps_e2e_session=${cookieVal}`;
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addCookies([{ name: "ps_e2e_session", value: cookieVal, url: BASE_URL }]);
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await page.goto(`${BASE_URL}/onboarding`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Save Jurisdiction/i }).click();
    await expect(page.getByText(/Mandatory Compliance Acknowledgments/i)).toBeVisible();
    await page.getByRole("checkbox").first().check();
    await page.getByRole("button", { name: /Record Acknowledgments/i }).click();
    await expect(page.getByText(/Option B — Start Your Own Matter/i)).toBeVisible();
    await page.getByLabel(/Matter working title/i).fill("Custom Thermal Manifold Assembly");
    await page.getByRole("button", { name: /Create Matter & Open Stage 1/i }).click();

    await page.waitForURL(/\/matters\/[0-9a-f-]+\/compliance/);
    const customMatterId = page.url().match(/\/matters\/([0-9a-f-]+)\//)![1];

    // Compliance stage must NOT show sample pre-filled copy
    await expect(page.getByText(/Fictional sample facts are pre-filled/i)).toHaveCount(0);
    await expect(page.getByText(/Enter your actual facts/i)).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-custom-compliance-desktop");

    // Zero auto-seeded uploads
    const uploadsRes = await fetch(`${BASE_URL}/api/tenancy/matters/${customMatterId}/uploads`, {
      headers: { cookie: cookieHeader },
    });
    expect(uploadsRes.status).toBe(200);
    const uploadsJson = (await uploadsRes.json()) as { uploads: unknown[] };
    expect(uploadsJson.uploads).toEqual([]);

    await page.goto(`${BASE_URL}/matters/${customMatterId}/disclosure`, { waitUntil: "load" });
    await expect(page.getByText(/sample/i)).toHaveCount(0);
    await assertAccessibleAndClean(page, "e2e-custom-disclosure-desktop");

    // Governance stage must have blank hold & wall reason defaults (no "Sample preservation notice")
    await page.goto(`${BASE_URL}/matters/${customMatterId}/governance`, { waitUntil: "load" });
    await expect(page.getByLabel(/Preservation Hold Reason/i)).toHaveValue("");
    await expect(page.getByLabel(/Conflict Reason/i)).toHaveValue("");
    await assertAccessibleAndClean(page, "e2e-custom-governance-desktop");

    expect(errors).toEqual([]);
    await ctx.close();
  });
});
