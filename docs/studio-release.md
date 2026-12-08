# Release Patent Studio on shipped-it.dev

Release only with [hosted acceptance #21](https://github.com/SiddharthMuramkar/patent/issues/21). A protected Vercel preview is for design QA; it is not the signed-in release. Use separate Staging WorkOS, Neon, and Render services, with only synthetic material. The OpenRouter smoke requires both actual route approval and per-project synthetic opt-in; deploying does not grant either.

## Cutover

1. Verify Diversified public pages, its WorkOS sign-in, and its social share image at `https://learn.value-it.xyz`. Fix any links still dependent on the moving hostnames. Leave its other Vercel aliases and the zone's nameservers, Clerk/auth and mail records alone. Record both existing project-domain assignments and the previous Patent deployment ID.
2. In **Patent Pilot Production** WorkOS, register `https://shipped-it.dev/callback` and `https://shipped-it.dev` for sign-out. Keep the existing callback and sign-out URLs for rollback; do not enable sign-up. In the Patent Vercel Production environment, set `PATENT_ORIGIN=https://shipped-it.dev` and `NEXT_PUBLIC_WORKOS_REDIRECT_URI=https://shipped-it.dev/callback`. Keep the session cookie host-only. Start and finish login on the apex.
3. Stage the exact tested commit on `patent-drafting-pilot` with `--prod --skip-domain` and verify its build. After staging gates pass, promote it and reassign **apex first**, directly to the Patent project. Then reassign **www** to Patent with a temporary 307 redirect to the apex. Moving www first would loop with the old apex-to-www redirect. Reconcile each assignment with Vercel before continuing; do not remove or transfer the registrar domain.
4. With a fresh browser, verify HTTPS and DNS on both hosts, path/query preservation for www and old tracking links, public landing, rejected non-owner/direct requests, WorkOS sign-in/out, and a synthetic draft → evidence trail → private current DOCX. Recheck Diversified at its surviving canonical host. Do not report release success until these and #21 pass.

## Rollback

If a hostname or release check fails, restore `www.shipped-it.dev` directly to Diversified **first**, then restore its apex with the original 308 to www. Roll back the Patent deployment and origin settings. Verify both restored addresses and the previous Patent sign-in. No cookies or browser-local progress move between origins. Keep sanitized evidence only.
