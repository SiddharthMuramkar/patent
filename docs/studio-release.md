# Release Patent Studio (Unified Platform)

Release the **private workspace** only after passing all five verification gates (`node db/migrate.mjs --bootstrap --verify-roles` 2x idempotent, Python worker `unittest`, Next.js `check && build`, `npm --prefix web test`, and `npm --prefix web run test:e2e`) alongside [hosted acceptance #21](https://github.com/SiddharthMuramkar/patent/issues/21). A protected Vercel preview is for design QA; it is not the signed-in release. Use separate Staging WorkOS, Neon, and Render services, with only synthetic material until the Real-Data Unlock Gate is explicitly enabled.

### Unified Workspace Routes
- Guided onboarding & compliance: `/onboarding`, `/compliance`, `/legal/*` (`/privacy` → `308 /legal/privacy`)
- Core 6-stage drafting studio: `/workspace`, `/matters/[matterId]/compliance`, `/disclosure`, `/claims`, `/draft`, `/drawings`, `/packages`
- Full platform tools: `/matters/[matterId]/ids`, `/profiles`, `/docket`, `/governance`, `/word`, `/docket` (+ `/api/docket/ics`), `/search` (Air-Gapped Search Sandbox), `/settings/organization`, `/public-references`

## Public site only

The public overview can be deployed and the apex/www reassigned independently. Until the workspace clears #21, keep the existing pilot origin and WorkOS allowlist unchanged. On the custom domain the overview shows pilot status; sign-in, callbacks and private APIs stay closed. Confirm Diversified works at its surviving canonical origin and preserve all DNS records.

If the custom domain is already assigned when #21 clears, skip reassignment. Set `PATENT_STUDIO_CANONICAL_ORIGIN=https://shipped-it.dev` along with the matching WorkOS application origin only for the approved workspace release.

## Cutover

1. Verify Diversified public pages, its WorkOS sign-in, and its social share image at `https://learn.value-it.xyz`. Fix any links still dependent on the moving hostnames. Leave its other Vercel aliases and the zone's nameservers, Clerk/auth and mail records alone. Record both existing project-domain assignments and the previous Patent deployment ID.
2. In **Patent Pilot Production** WorkOS, pre-register `https://shipped-it.dev/callback` and allow `https://shipped-it.dev` for sign-out. Keep the old entries for rollback. Stage the exact tested commit on `patent-drafting-pilot` with `--prod --skip-domain`, `PATENT_ORIGIN=https://shipped-it.dev`, `NEXT_PUBLIC_WORKOS_REDIRECT_URI=https://shipped-it.dev/callback`, and **no** `PATENT_STUDIO_CANONICAL_ORIGIN`. Leave Public references off unless separately approved at the new origin. The existing Vercel deployment should keep serving its old origin until cutover.
3. After staging gates pass, move **apex first** to Patent and promote the staged build. Set the default application's Initiate login URI to `https://shipped-it.dev/sign-in` and test with a fresh browser on the apex. Auth is single-origin and cookies are host-only: if the promotion also changes the old Vercel alias, announce a brief old-host sign-in maintenance window; do not claim both logins work from one deployment. Then move **www** to Patent with a temporary 307 to the apex. Moving www first could loop with the old apex-to-www redirect. Do not remove or transfer the registrar domain.
4. Before redirecting the old Vercel host, verify HTTPS and DNS, public landing, rejected non-owner/direct requests, WorkOS sign-in/out and synthetic draft → evidence trail → private DOCX on the apex. Only then set `PATENT_STUDIO_CANONICAL_ORIGIN=https://shipped-it.dev` (must equal `PATENT_ORIGIN`) and deploy. Verify legacy `/`, `/workspace` and `/sign-in` links preserve a single valid `job` UUID and work after fresh sign-in. Verify www path/query handling and recheck Diversified on its surviving canonical host. Do not report success until these and #21 pass.

## Rollback

If a hostname or release check fails, restore the prior compatible Patent deployment with the old origin, no legacy redirect and the prior WorkOS Initiate login URI. Restore `www.shipped-it.dev` to Diversified **first**, then restore its apex with the original 308 to www. Verify both restored addresses and the previous Patent sign-in. No cookies or browser-local progress move between origins. Keep sanitized evidence only.
