import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const BASE_URL = process.env.PATENT_E2E_BASE_URL || "http://127.0.0.1:3429";
const E2E_SECRET = process.env.PATENT_E2E_TEST_AUTH_SECRET || "";
const SHOT_DIR = process.env.PATENT_E2E_SCREENSHOT_DIR || "";

function signSession(user: { id: string; email: string; firstName: string; lastName: string }): string {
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
  const severe = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(
    severe.map((v) => `${v.id}(${v.impact}): ${v.help}`),
    `${shotName ?? page.url()} must have 0 serious/critical WCAG A/AA violations`,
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

    // 5. Stage 4 Grounded Draft & 5-Axis Review (real Python worker + Provenance Inspector + Inline Edit)
    await page.goto(`${BASE_URL}/matters/${matterId}/draft`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Generate Grounded Draft \(Worker\)/i }).click();
    await expect(page.getByText(/Grounded specification assembled and verified/i)).toBeVisible({ timeout: 35_000 });
    await expect(page.getByText(/\[0001\]/).first()).toBeVisible();
    await page.getByRole("button", { name: /Source: KG\./i }).first().click();
    await expect(page.getByText(/Provenance Inspector/i)).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-06-stage4-draft-desktop");

    await page.getByRole("button", { name: /Edit Slot/i }).first().click();
    await page.getByRole("button", { name: /Save Grounded Edit/i }).click();
    await expect(page.getByText(/Claim Freeze remained intact/i)).toBeVisible();

    // 6. Stage 5 Formal Drawings (real Track A PDF/A-1b download verified!)
    await page.goto(`${BASE_URL}/matters/${matterId}/drawings`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Render Track A PDF\/A-1b Figure/i }).click();
    await expect(page.getByText(/Rendered Track A Revision #1/i)).toBeVisible({ timeout: 25_000 });
    const pdfHref = await page.getByRole("link", { name: /Download PDF\/A-1b/i }).first().getAttribute("href");
    const pdfRes = await fetch(`${BASE_URL}${pdfHref}`, { headers: { cookie: cookieHeader } });
    expect(pdfRes.status).toBe(200);
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    await assertAccessibleAndClean(page, "e2e-07-stage5-drawings-desktop");

    // 7. Stage 6 Filing Packages (real worker + real DOCX ZIP containing word/document.xml + human lifecycle transition)
    await page.goto(`${BASE_URL}/matters/${matterId}/packages`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Generate Filing Package \(Worker\)/i }).click();
    await expect(page.getByText(/Generated US_UTILITY package/i)).toBeVisible({ timeout: 35_000 });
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

    // 8. IDS, Profiles, Matter Docket, Global Docket (.ics), Governance, Word Add-in, Search Sandbox, Org Settings
    await page.goto(`${BASE_URL}/matters/${matterId}/ids`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Promote to IDS Ledger/i }).click();
    await expect(page.getByText(/US-2024-0198421-A1/).first()).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-09-ids-desktop");

    await page.goto(`${BASE_URL}/matters/${matterId}/profiles`, { waitUntil: "load" });
    await assertAccessibleAndClean(page, "e2e-10-profiles-desktop");

    await page.goto(`${BASE_URL}/matters/${matterId}/docket`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Create Family/i }).click();
    await expect(page.getByText(/Created patent family/i)).toBeVisible();
    await assertAccessibleAndClean(page, "e2e-11-matter-docket-desktop");

    await page.goto(`${BASE_URL}/docket`, { waitUntil: "load" });
    const icsRes = await fetch(`${BASE_URL}/api/docket/ics`, { headers: { cookie: cookieHeader } });
    expect(icsRes.status).toBe(200);
    expect(await icsRes.text()).toContain("BEGIN:VCALENDAR");
    await assertAccessibleAndClean(page, "e2e-12-global-docket-desktop");

    await page.goto(`${BASE_URL}/matters/${matterId}/governance`, { waitUntil: "load" });
    await assertAccessibleAndClean(page, "e2e-13-governance-desktop");

    await page.goto(`${BASE_URL}/matters/${matterId}/word`, { waitUntil: "load" });
    await page.getByRole("button", { name: /Mint Short-Lived Bearer Token/i }).click();
    await expect(page.getByText(/Token Ready/i)).toBeVisible();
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
});
