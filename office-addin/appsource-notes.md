# Patent Studio Word Review — AppSource packaging notes

This package is an add-in-only Office.js TaskPaneApp for Microsoft Word.

## Manifest and CSP
- `manifest.xml` targets only the Word `Document` host with `ReadWriteDocument` permission and a hard `WordApi` 1.6 requirement (`DefaultMinVersion="1.6"` plus `MinVersion="1.6"`).
- The manifest is valid for sideloading and Microsoft 365 Centralized Deployment; it carries AppSource metadata (`SupportUrl`, icons, `AppDomains`, `VersionOverrides` ribbon command).
- `taskpane.html` carries a strict Content-Security-Policy: `default-src 'none'`, `frame-src 'none'`, `base-uri 'none'`, `form-action 'none'`, and a `script-src` limited to `'self'` plus the Microsoft Office.js CDN (`https://appsforoffice.microsoft.com`). No inline or third-party scripts, no forms, and no iframes are permitted.
- `taskpane.js` loads Office.js only from the Microsoft CDN and authenticates exclusively through `Office.context.ui.displayDialogAsync` with WorkOS AuthKit OAuth 2.0 Authorization Code + PKCE (S256). Authorization codes are exchanged for short-lived bearer tokens (<= 3600 seconds) held only in closure memory; tokens never touch the document, custom XML, Office settings, browser storage, or URLs.

## Host-floor and document refusal states
- Supported: Windows WebView2, Mac, Word on the web, Word 2024 and Microsoft 365 Current Channel with WordApi 1.6.
- Refused with explicit states: `UNSUPPORTED_HOST_API` (below WordApi 1.6), `UNSUPPORTED_PLATFORM` (mobile/iPad and legacy hosts), `UNSUPPORTED_OFFICE_VERSION` (perpetual Office 2019/2021), `PASSWORD_PROTECTED`, `IRM_PROTECTED`, `MACRO_ENABLED` (.docm), and `EMBEDDED_OLE`.
- Every server session is bound to `(tenant_id, matter_id, member_id, working_copy_id, base_revision_id, base_ir_hash)` and a single-use commit nonce; RLS and ethical-wall membership are revalidated on every request, presence, lock, and edit event.

## Retention disclosure
The taskpane displays the explicit M365/OneDrive/Copilot non-ZDR retention disclosure before download. The default download target is `local-disk`; remote OneDrive/M365 storage requires explicit acknowledgement.

## AppSource checklist
1. Validate `manifest.xml` with `validateAddinManifest` and `taskpane.html`/`taskpane.js` with `validateTaskpaneCsp`/`validateTaskpaneScript` (`web/src/word-host.ts`).
2. Confirm icons, `SupportUrl`, `AppDomains`, and `VersionOverrides` resolve on the production HTTPS origin (placeholder `*.example.test` URLs are synthetic for this public repository).
3. Confirm the strict CSP meta tag and Microsoft-only Office.js script origin.
4. Confirm host-floor refusal tests cover WordApi < 1.6, mobile/iPad, Office 2019/2021, password-protected, IRM, macro-enabled, and embedded-OLE states.
5. Confirm PKCE dialog auth tests prove memory-only tokens and zero document/custom-XML/settings/storage/URL secret persistence.
6. Run the Word Add-in integration suite (`web/test/word-addin.test.ts`) covering working copy issuance, findings/provenance navigation, tracked-change sync, hardened OOXML parsing, re-anchoring/tombstones, 409 stale rebase, claim re-freeze, presence/locking, offline queue, expanded blocks, and comment writeback.
