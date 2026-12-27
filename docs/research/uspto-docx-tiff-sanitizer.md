# Verify USPTO Patent Center DOCX/TIFF rules and Dual-DOCX OOXML sanitizer contract

## Executive Answer

USPTO Patent Center validates uploaded DOCX filings against strict OOXML structural and typography rules, issuing fatal submission-blocking errors for unrecognized fonts (`INVALID_FONT`), content controls (`REMOVE_CONTENT_CONTROL`), custom XML (`REMOVE_CUSTOM_XML`), missing recognized section headings (`NO_HEADINGS`), non-portrait pages (`PAGE_ORIENTATION`), oversized pages (`PAGE_SIZE`), and prohibited fields (`INVALID_FIELD_*`), while emitting non-blocking warnings—and automatically mutating—tracked changes (`ACCEPT_REVISIONS`), comments (`REMOVE_COMMENTS`), bookmarks (`REMOVE_BOOKMARKS`), and hidden items (`REMOVE_HIDDEN`) ([DOCX Conversion Services Errors and Warnings](https://www.uspto.gov/sites/default/files/documents/DOCX_Feedback_Errors_and_Warnings.pdf); [DOCX Quick Start Guide §3.5](https://www.uspto.gov/sites/default/files/documents/DOCX_QSG_Final.pdf)). Effective **August 2026**, Patent Center eliminates the intermediate pre-submission PDF step and converts DOCX files **directly to TIFF** for pre-submission inspection, while preserving the uploaded DOCX as the authoritative evidentiary copy ([Official Gazette Notice, Aug. 3, 2026](https://www.uspto.gov/sites/default/files/documents/og-docx-update-aug2026.pdf)).

To comply without corrupting legal disclosures or losing internal review context, an `lxml` OOXML pipeline must emit two separate artifacts from a shared canonical IR: (1) `review_redline.docx` (preserving `w:sdt` content controls, `<w:ins>`/`<w:del>` revisions, `comments.xml`, watermarks, and traceability metadata) and (2) `filing_clean.docx` (stripping or unwrapping all forbidden/mutating OOXML elements, `vbaProject.bin`, and `theme1.xml`/`styles.xml` theme-font bindings, pinning approved fonts plus `Cambria Math` for `m:oMath` equations, and verifying rendered parity via local headless LibreOffice + 300-DPI TIFF inspection). India Form 2 export can share the A4/font/1.5-spacing pipeline while diverging via jurisdiction adapters for stricter margins (4 cm top/left, 3 cm bottom/right), every-5th-line numbering, and embedded Form 2 preamble/signature blocks ([IP India Rule 9](https://www.ipindia.gov.in/acts/patent-rules-2003/rule-8-2); [IP India Rule 13](https://ipindia.gov.in/acts/patent-rules-2003/rule-13)). Under the 2025–2026 USPTO fee schedule, excess independent claims (`>3`) cost $600/$240/$120, excess total claims (`>20`) cost $200/$80/$40, multiple dependent claims cost $925/$370/$185, and the non-DOCX surcharge under `37 CFR 1.16(u)` is $430/$172/$86 ([eCFR 37 CFR 1.16](https://www.ecfr.gov/current/title-37/section-1.16); [USPTO Fee Schedule](https://www.uspto.gov/sites/default/files/documents/USPTO-fee-schedule_current.pdf)).

---

## Verified Findings

### 1. USPTO Patent Center DOCX Rules & August 2026 DOCX-to-TIFF Workflow

#### 1.1 Approved Font List & `INVALID_FONT` / Theme-Font Pitfalls
- **Official Supported Fonts (42 entries):** Per [DOCX Supported Font List (Nov. 6, 2023)](https://www.uspto.gov/sites/default/files/documents/DOCX_Supported_Font_List_11_6_2023.pdf) and [Patent Center Release Notes](https://www.uspto.gov/patents/apply/patent-center), the USPTO-approved list comprises:
  - *Modern Microsoft / Sans-Serif:* `Aptos`, `Aptos Black`, `Aptos Display`, `Aptos Extra`, `Aptos Light`, `Aptos Mono`, `Aptos Narrow`, `Aptos Semi`, `Arial`, `Arial Black`, `Arial Narrow`, `Arial Rounded Mt`, `Arial Unicode Ms`, `Bierstadt`, `Bierstadt Display`, `Calibri`, `Liberation`, `Liberation Sans`, `Lucida Sans`, `Tahoma`, `Trebuchet MS`, `Verdana`.
  - *Serif / Monospace / Display:* `Cambria`, `Castellar`, `Courier New`, `Georgia`, `Monaco`, `Times`, `Times New Roman`, `Wide Latin`.
  - *Math / Symbol:* `Cambria Math`, `Segoe UI Symbol`, `STIXGeneral`, `Symbol`.
  - *East Asian:* `Batang`, `Batangche`, `MingLiU ExtB`, `MS mincho`, `MS pmincho`, `Pmingliu`, `PMingLiU ExtB`, `SimSun`.
  *(Note: `Aptos` was explicitly added Nov. 3, 2023; older guides such as the June 2021 `DOCX_QSG_Final.pdf` omit `Aptos`, `Bierstadt`, `Liberation`, and `Segoe UI Symbol`.)*
- **Blocking Font Errors vs. Warnings:** [DOCX Feedback Errors and Warnings](https://www.uspto.gov/sites/default/files/documents/DOCX_Feedback_Errors_and_Warnings.pdf) defines two fatal content-level errors: `INVALID_FONT` (*"The attached document contains fonts that are not recognized by the system. Please correct the fonts in the document before proceeding."*) and `INVALID_FONT_CHAR` (*"The document references characters that cannot be displayed in the identified font."*). Unused unapproved fonts in style definitions trigger a Corrected Warning (`REPLACED_FONT_UNUSED`). *(Verification note: The numeric UI code `2009` cited in ticket prompts did not appear in the retrieved primary USPTO PDFs and is marked unverified against primary text.)*
- **Theme-Font (`theme1.xml` / `styles.xml`) Pitfall:** Under ISO/IEC 29500-1 and `[MS-OE376]` §2.1.90 ([MS-OE376 rFonts](https://learn.microsoft.com/en-us/openspecs/office_standards/ms-oe376/dcf1caba-49a9-40e3-ba36-32b9e205434f)), `<w:rFonts>` attributes `w:asciiTheme`, `w:hAnsiTheme`, `w:cstheme`, and `w:eastAsiaTheme` **override** explicit `w:ascii`/`w:hAnsi` attributes and resolve against `word/theme/theme1.xml` (`<a:fontScheme><a:majorFont>` and `<a:minorFont>`, which routinely declare unapproved typefaces such as `Constantia`, `Calibri Light`, or regional `<a:font script="...">` fonts like `Browallia New` or `Mangal`; see [Microsoft Docs: theme1.xml](https://learn.microsoft.com/en-us/previous-versions/office/developer/office-2007/cc964302(v=office.12)?redirectedfrom=MSDN)). Additionally, `word/styles.xml` `<w:docDefaults><w:rPrDefault><w:rPr>` ([MS OpenXML DocDefaults](https://learn.microsoft.com/en-us/dotnet/api/documentformat.openxml.wordprocessing.docdefaults?view=openxml-3.0.1)) propagates default font slots across unstyled runs, and Word selects among `ascii`, `hAnsi`, `eastAsia`, and `cs` by Unicode code-point block (and restricts font names to `< 32` characters).

#### 1.2 Recognized Section Headings, Numbering, Equations, and Tables
- **Section Headings & Auto-Splitting:** For multi-section DOCX uploads (assigned document code `App.text`), Patent Center requires recognized headings on a line by themselves (and on the first line of Claims, Abstract, and Drawings sections); missing headings cause fatal `NO_HEADINGS` ([DOCX Filing Tips Oct. 2024](https://www.uspto.gov/sites/default/files/documents/DOCX_Filing_Tips_and_Best_Practices_October_8_2024.pdf); [DOCX Feedback Errors and Warnings](https://www.uspto.gov/sites/default/files/documents/DOCX_Feedback_Errors_and_Warnings.pdf)). Recognized keywords from [DOCX Quick Start Guide §4.1](https://www.uspto.gov/sites/default/files/documents/DOCX_QSG_Final.pdf) include:
  - *Specification:* `SPECIFICATION`, `TITLE OF (THE ) INVENTION`, `DESCRIPTION OF (THE ) INVENTION`, `INVENTION TITLE`, `INVENTIONSPECIFICATION`, `INVENTIONDESCRIPTION` (plus standard subsections such as `CROSS-REFERENCE TO RELATED APPLICATIONS`, `BACKGROUND OF (THE ) INVENTION`, `SUMMARY OF (THE ) INVENTION`, `BRIEF DESCRIPTION OF (THE ) DRAWINGS`, `DETAILED DESCRIPTION (OF THE INVENTION)`).
  - *Claims:* `Claim`, `Claims`, `Patent Claims`, `What is claimed`, `What is claimed is`, `Claimed are`, `I claim`, `We (hereby ) claim`, `We Claim`, `In the claims`, `The claims (here ) defining the invention are`, `Claim or Claims`, `What is put forth is`.
  - *Abstract:* `ABSTRACT`, `ABSTRACT OF (THE ) INVENTION`, `INVENTIONABSTRACT`, `DISCLOSURE ABSTRACT`, `ABSTRACT OF (THE ) DISCLOSURE`, `CONCLUSION`.
- **Paragraph Numbering (`[0001]`):** Per the [USPTO Nonprovisional Utility Application Filing Guide](https://www.uspto.gov/patents/basics/apply/utility-patent) and [USPTO OG Notice (Nov. 2, 1999)](https://www.uspto.gov/web/offices/com/sol/og/1999/week44/patgol3.htm), specification paragraphs (excluding headings, claims, abstract, tables, formulas, and lists) should be numbered consecutively with 4-digit Arabic numerals in brackets (`[0001]`, `[0002]`, ...) as the first item of each paragraph. Non-compliance triggers warnings (`PARAGRAPH_NUMBER`, `PARAGRAPH_NUMBERING_MISSING`, `PARAGRAPH_NUMBERING_NOT4DIGITS`, `PARAGRAPH_NUMBERING_NOT_CONSECUTIVE`, `PARAGRAPH_NUMBERING_DUPLICATE`).
- **Claim Numbering (`1.`):** Per [MPEP § 608.01(i)–(j)](https://www.uspto.gov/web/offices/pac/mpep/s608.html) (`37 CFR 1.126`, `1.75(h)`), claims must start on a separate page and be numbered consecutively in Arabic numerals (`1.`, `2.`, ...; single claim unnumbered). Brackets, `"Claim 1"`, or trailing commas trigger warnings (`NO_CLAIMS_DETECTED`, `CLAIM_NUMBER_INVALID`, `CLAIM_ENDS_ON_COMMA`, `CLAIM_NUMBER_MISSING_OR_OUT_OF_ORDER`, `CLAIM_CONTAINS_MULTIPLE_SENTENCES`, `CLAIM_MISSING_PERIOD_AT_END`, `CLAIM_NOT_ALTERNATIVE_ONLY_DEPENDENCY`).
- **Equations (OMML) & Tables:**
  - Patent Center supports native OMML/MathML and legacy OLE objects (`Equation.3`, `Equation.DSMT4`, `ChemDraw.Document.6.0`, `ACD.ChemSketch.20`, `Visio.Drawing.11`) ([USPTO DOCX Page](https://www.uspto.gov/patents/docx); [DOCX Filing Tips Oct. 2024](https://www.uspto.gov/sites/default/files/documents/DOCX_Filing_Tips_and_Best_Practices_October_8_2024.pdf)).
  - Patent Center explicitly recommends using **`Cambria Math` exclusively** for equations to preserve rendering fidelity, and notes that **SVG images (including equations embedded as SVG) are unsupported in multi-section DOCX documents** ([Patent Center Known Issues/Resolved](https://www.uspto.gov/patents/apply/patent-center)).
  - Per `[MS-OE376]` §2.1.1850 ([MS-OE376 oMath](https://learn.microsoft.com/en-us/openspecs/office_standards/ms-oe376/1d77457b-2884-4749-9b4a-c150ca13cc19)), `m:oMath` must reside inside a `<w:p>` (or `<m:oMathPara>` inside `<w:p>` for display math), cannot nest inside another `m:oMath`, and adjacent `m:oMath` nodes merge unless separated by `<w:br/>`.
  - Native tables (`w:tbl`) must remain within portrait margins (`PAGE_ORIENTATION` is fatal; `INVALID_MARGIN` and `INVALID_BACKGROUND_COLOR` emit warnings), avoid text frames (`XML4IP_TEXT_FRAME_FAILURE`), and not receive standalone `[0001]` numbers.

#### 1.3 August 2026 Direct DOCX-to-TIFF Pre-Submission Converter
- Per the [Official Gazette Notice dated Aug. 3, 2026](https://www.uspto.gov/sites/default/files/documents/og-docx-update-aug2026.pdf) and [Patent Center](https://www.uspto.gov/patents/apply/patent-center), effective **August 2026**, Patent Center no longer converts DOCX files to PDF during pre-submission; instead, it converts DOCX **directly to TIFF** so applicants can preview/download TIFF pages prior to filing.
- Post-submission, applicants retain the option to download DOCX, PDF, or WIPO ST.96 XML ([Legal Framework PES Sept. 2025 §D1](https://www.uspto.gov/sites/default/files/documents/2025LegalFrameworkPES.pdf)).
- Crucially, the **uploaded DOCX remains the source/evidentiary copy** for record corrections (`86 FR 29571`), and applicants may still upload a single **Auxiliary PDF** following the DOCX Quick Reference Guide without incurring the `1.16(u)` surcharge.

---

### 2. Dual-DOCX `lxml` OOXML Sanitizer Contract & India Form 2 Shared Abstraction

#### 2.1 Artifact Separation (`review_redline.docx` vs. `filing_clean.docx`)
Based on `DOCX_Feedback_Errors_and_Warnings.pdf`, `DOCX_QSG_Final.pdf` §3.5, `[MS-OE376]`, and `[MS-OVBA]`:

| OOXML Element / OPC Part | `review_redline.docx` (Counsel/Review) | `filing_clean.docx` (Patent Center Submission) | USPTO Trigger if Uncleaned |
| :--- | :--- | :--- | :--- |
| `w:sdt` / `w:sdtContent` (Content Controls) | **Retained** (clause/field traceability) | **Unwrapped** (promote `w:sdtContent` children, strip `w:sdt` & `w:sdtPr`) | **Fatal:** `REMOVE_CONTENT_CONTROL` |
| `customXml/` parts & `w:customXml` | **Retained** (optional IDs) | **Deleted** + `relationships`/content-types pruned | **Fatal:** `REMOVE_CUSTOM_XML` |
| `<w:ins>`, `<w:del>`, `<w:delText>`, `*Change` | **Retained** (redline diff) | **Accepted/Baked** (unwrap `w:ins`, delete `w:del` & `*Change`) | **Warning/Mutated:** `ACCEPT_REVISIONS`, `TRACK_CHANGES_DETECTED`, `CONCURRENT_INSERT_DELETE` |
| `comments.xml`, `w:commentRange*`, `w:commentReference` | **Retained** | **Deleted** (parts, rels, and anchor/ref nodes) | **Warning/Mutated:** `REMOVE_COMMENTS` |
| `vbaProject.bin`, `vbaData.xml` (`[MS-OVBA]`) | **Stripped** (or isolated) | **Deleted** + `.docx` content type enforced | Security / corrupt package risk |
| `theme1.xml` `<a:fontScheme>`, `w:rFonts` `*Theme` attrs, `styles.xml` `<w:docDefaults>` | Optional theme | **Normalized**: strip `*Theme` attrs (`asciiTheme`, `hAnsiTheme`, `eastAsiaTheme`, `cstheme`), strip unapproved `theme1.xml` fonts, pin approved literal `w:rFonts` (`Cambria Math` inside `m:oMath`/`m:rPr`) | **Fatal:** `INVALID_FONT`, `INVALID_FONT_CHAR`; **Warning:** `REPLACED_FONT_UNUSED` |
| `w:vanish` / `w:specVanish` (hidden text) | **Retained** (if needed) | **Deleted** (remove runs with `w:vanish` or strip hidden elements) | **Warning/Mutated:** `REMOVE_HIDDEN` |
| Watermark (`v:shape` / `w:hdr` watermark) & Traceability Appendix | **Retained** | **Deleted** (remove watermark shapes & internal appendix) | **Warning:** `FIGURES_IN_SPECIFICATION` / `REPLACED_ARTIFACTS_WITH_IMAGES` / stray text |
| `w:fldSimple` / `w:fldChar` (`PAGEREF`, `STYLEREF`, `AUTONUM*`, `HYPERLINK` local, `FORMCHECKBOX`, `QUOTE`, `RD`, etc.) | Optional | **Flattened/Stripped** to static `<w:t>` (or deleted) | **Fatal:** `INVALID_FIELD_*` |
| `w:bookmarkStart` / `w:bookmarkEnd`, `w:lnNumType`, `w:pgSz` | Optional | Strip bookmarks; strip `w:lnNumType`; enforce Letter/A4 **Portrait** | **Fatal:** `PAGE_ORIENTATION`, `PAGE_SIZE`; **Warning:** `REMOVE_BOOKMARKS`, `REMOVE_LINE_NUMBERS` |

#### 2.2 Local Headless LibreOffice -> 300-DPI TIFF Parity Verification
- USPTO lists LibreOffice as a supported DOCX generator ([USPTO DOCX Page](https://www.uspto.gov/patents/docx)), and [Legal Framework PES §D2](https://www.uspto.gov/sites/default/files/documents/2025LegalFrameworkPES.pdf) mandates **>= 300 DPI** resolution and portrait orientation for scanned/image submissions so details reproduce in black-and-white publication.
- Running local headless LibreOffice (`soffice --headless --convert-to pdf`) followed by 300-DPI rasterization to TIFF (e.g., Ghostscript/Poppler/ImageMagick) verifies pagination, margins (`37 CFR 1.52`), table wrapping, and `m:oMath` (`Cambria Math`) glyph layout before upload. *Caveat:* Local LibreOffice rasterization is a heuristic pre-flight check, not an exact clone of USPTO's server-side August 2026 DOCX-to-TIFF converter; final visual parity must still be confirmed in Patent Center's pre-submission TIFF viewer ([OG Notice Aug. 2026](https://www.uspto.gov/sites/default/files/documents/og-docx-update-aug2026.pdf)).

#### 2.3 Shared Abstraction with India Form 2 (A4) Export
- **Shared Core:** Canonical structured IR (`title`, `sections`, `paragraphs`, `claims`, `abstract`, `tables`, `omml_equations`, `images`), A4 paper compatibility (`21.0 cm × 29.7 cm` is valid in both USPTO `37 CFR 1.52(a)(1)(i)` and IP India `Rule 9(1)(b)`), shared font intersection (`Arial`, `Times New Roman`, `Courier New` at 12 pt / `>= 0.28 cm` character height per [IP India Manual §03.04.05](https://ipindia.gov.in/frontend/pdf/patents/1_28_1_manual-of-patent-office-practice_and-procedure.pdf) & [IP India Rule 9(1)(a)](https://www.ipindia.gov.in/acts/patent-rules-2003/rule-8-2)), 1.5 line spacing, and bottom-centered Arabic page numbering (`Rule 9(1)(c)` / `37 CFR 1.52(b)(3)`).
- **Jurisdiction-Specific Adapters:**
  - *Margins:* US `37 CFR 1.52(a)(1)(ii)` requires `>= 2.0 cm` top/right/bottom and `>= 2.5 cm` left; India `Rule 9(1)(b)` requires **`>= 4.0 cm` top & left and `>= 3.0 cm` bottom & right**.
  - *Line vs. Paragraph Numbering:* US uses `[0001]` paragraph numbering and **strips** continuous line numbering (`REMOVE_LINE_NUMBERS`); India `Rule 9(1)(d)` **requires numbering every 5th line** of description and claims in the right half of the left margin (`<w:lnNumType w:countBy="5"/>`).
  - *Structural Framing:* US separates ADS (`1.76`) and Declaration (`1.63`) from the DOCX body; India Form 2 ([Indian Patent Rules PDF](https://ipindia.gov.in/frontend/pdf/patents/rules/Indian_Patent_Rules_2003__1_.pdf); [Rule 13](https://ipindia.gov.in/acts/patent-rules-2003/rule-13)) embeds Title, Applicant(s) Name/Nationality/Address, statutory Preamble, Description starting on next page, Claims starting with *"I/We claim"* on a separate page with **Date and Signature at the end of the last claim page**, and Abstract on a separate page (`<= 150` words, title `<= 15` words).

---

### 3. 37 CFR 1.16 Fee Schedule (2025–2026), Tier-1 Artifacts, and Signature/Identity Boundaries

#### 3.1 Excess-Claim & Non-DOCX Surcharge Schedule (Effective Jan. 19, 2025; Current through Nov. 2026)
Per [eCFR 37 CFR 1.16](https://www.ecfr.gov/current/title-37/section-1.16) (amended `89 FR 92003`, Nov. 20, 2024), [USPTO Fee Schedule (Last Revised Nov. 1, 2026)](https://www.uspto.gov/sites/default/files/documents/USPTO-fee-schedule_current.pdf), and [FY2025 Fee Rule Quick Reference Guide](https://www.uspto.gov/sites/default/files/documents/quick-reference-guide-to-the-fy2025-patent-fee-setting-rule.pdf):

| 37 CFR § | Fee Codes | Description | Large (Undiscounted) | Small (`§ 1.27`) | Micro (`§ 1.29`) |
| :--- | :--- | :--- | :---: | :---: | :---: |
| `1.16(h)` | 1201/2201/3201 | Each independent claim in excess of 3 | **$600** | **$240** | **$120** |
| `1.16(i)` | 1202/2202/3202 | Each total claim in excess of 20 | **$200** | **$80** | **$40** |
| `1.16(j)` | 1203/2203/3203 | Multiple dependent claim (per application) | **$925** | **$370** | **$185** |
| `1.16(u)` | 1054/2054/3054 | Non-DOCX filing surcharge (35 U.S.C. 111(a) utility) | **$430** | **$172** | **$86** |

- *Scope of `1.16(u)`:* Increased from $400/$160/$80 to **$430/$172/$86** effective Jan. 19, 2025. Applies to original nonprovisional utility filings (including continuations, divisionals, CIPs, and same-day preliminary amendments); exempts design, plant, provisional, and reissue applications, as well as drawings submitted in PDF ([USPTO Utility Patent Guide](https://www.uspto.gov/patents/basics/apply/utility-patent); [Legal Framework PES §D1](https://www.uspto.gov/sites/default/files/documents/2025LegalFrameworkPES.pdf)). Paper filings additionally incur the `1.16(t)` non-electronic surcharge ($400 Large / $200 Small & Micro).

#### 3.2 Tier-1 US Filing Package Artifacts
1. **Application Body (`filing_clean.docx`):** Specification, Claims, and Abstract in DOCX (`App.text` multi-section or separate files) + optional single Auxiliary PDF per QRG.
2. **Application Data Sheet (ADS, Form PTO/AIA/14) — [37 CFR 1.76](https://www.ecfr.gov/current/title-37/section-1.76):** Bibliographic data (inventor legal names, residences, mailing addresses; correspondence Customer Number; application type/title/drawing count; domestic benefit/foreign priority under `§§ 1.55, 1.78`). Under `§ 1.76(e)`, an **unsigned ADS is treated only as a transmittal letter**.
3. **Information Disclosure Statement (IDS, Form SB/08) — [USPTO Patent Forms](https://www.uspto.gov/patents/apply/forms):** Recommended `SB/08 – Patent Center` auto-load version (updated `03/2026`), plus `SB/08c` (`01/2025`) for IDS size fee / written assertion under `37 CFR 1.98`.
4. **Inventor's Oath or Declaration — [37 CFR 1.63](https://www.ecfr.gov/current/title-37/section-1.63):** Executed by each inventor (or `§ 1.64` substitute statement), stating original/first inventorship, authorization, `§ 1.56` duty of disclosure awareness, and `18 U.S.C. 1001` willful false statement acknowledgment. Late submission incurs `1.16(f)` surcharge ($170/$68/$34).
5. **Drawings — [37 CFR 1.84](https://www.ecfr.gov/current/title-37/section-1.84):** Black-and-white solid lines normally required (`§ 1.84(a)(1)`); color drawings in utility applications require a granted petition (`§ 1.84(a)(2)`); PDF accepted without `1.16(u)` surcharge; portrait orientation and `>= 300 DPI` required ([Legal Framework PES §D2](https://www.uspto.gov/sites/default/files/documents/2025LegalFrameworkPES.pdf)).

#### 3.3 ID.me & `37 CFR 1.4(d)` / `11.18(b)` Legal Boundary
- **Identity Verification (`ID.me`):** Registered Patent Center eFiler status (required to save drafts, submit follow-on filings, pay fees, and manage applications) requires linking a `USPTO.gov` account to **ID.me** (Self-Service or Video Chat Agent) and completing Patent Center self-enrollment ([Getting Started: Patent Center New Users](https://www.uspto.gov/patents/apply/applying-online/getting-started-new-users)).
- **Signature & Certification Boundary (`37 CFR 1.4(d)` & `11.18(b)`):**
  - [37 CFR 1.4(d)(1)–(4)](https://www.ecfr.gov/current/title-37/section-1.4) permits: (1) wet-ink handwritten signatures (or copies); (2) **S-signatures** (`/Name/`, restricted to letters/Arabic numerals/spaces/commas/periods/apostrophes/hyphens, plus `#` only before a practitioner registration number); (3) graphic representations of handwritten/S-signatures; and (4) **document-signing software e-signatures** (e.g., DocuSign/Adobe Sign) preserving an audit trail/certificate/token with an explicit e-signature notice and adjacent printed name (no forward slashes needed).
  - **Hard Automation Prohibition:** Under `37 CFR 1.4(d)(5)(ii)` and [37 CFR 11.18(a)](https://www.ecfr.gov/current/title-37/section-11.18), **only the named signer may personally insert or apply their own S-signature or electronic signature**; a software pipeline cannot auto-populate an inventor's or practitioner's signature. A submitter presenting a document signed by another must have a reasonable basis to believe the signer personally inserted it and retain authenticity evidence. Presenting any paper constitutes a `§ 11.18(b)` certification (factual truth under `18 U.S.C. 1001` criminal penalties and reasonable inquiry), and `§ 1.4(d)(6)` forbids altering certification text on USPTO forms.

---

## Risks, Gotchas & Verification Checks

1. **Unstripped Theme-Font Trap (`theme1.xml` / `styles.xml`):** Word templates default to `w:asciiTheme="minorHAnsi"` / `w:hAnsiTheme` and `<a:fontScheme>` in `theme1.xml`, which silently overrides literal `w:ascii="Times New Roman"` per `[MS-OE376]` §2.1.90. Always verify via XML XPath that **zero** `*Theme` attributes exist on any `<w:rFonts>` in `document.xml`, `styles.xml`, `numbering.xml`, `footnotes.xml`, or `endnotes.xml`, and that `theme1.xml` contains only USPTO-approved font names.
2. **SVG Equations & Non-`Cambria Math` Runs:** Embedding equations as SVG in a multi-section DOCX fails in Patent Center ([Patent Center](https://www.uspto.gov/patents/apply/patent-center)). Keep equations as native OMML (`m:oMath` / `m:oMathPara`) with `Cambria Math` pinned on `<m:rPr><w:rFonts>`, or convert SVG figures to `>= 300 DPI` raster PNG/TIFF.
3. **Unintended Server-Side Mutation:** Uploading tracked changes, comments, hidden text (`w:vanish`), or hyperlinks causes Patent Center to auto-accept/strip them (`ACCEPT_REVISIONS`, `REMOVE_COMMENTS`, `REMOVE_HIDDEN`, `HYPERLINK_CONVERTED_TO_STATIC`). Never rely on USPTO's server-side corrector—sanitize locally in `filing_clean.docx` and diff extracted plain text against `review_redline.docx` (with revisions accepted) before submission.
4. **Cross-Jurisdiction Margin/Numbering Collision:** Running US sanitization on an India Form 2 export—or failing to strip India's `w:lnNumType w:countBy="5"` and Form 2 signature block before US upload—will trigger USPTO `REMOVE_LINE_NUMBERS` warnings or extraneous disclosure text. Enforce strict jurisdiction-specific post-export validators (US: `>=2.0/2.5 cm` margins, `[0001]` paragraphs, no line numbers, no inline signature; IN: `>=4.0/3.0 cm` margins, `countBy="5"` line numbers, Form 2 preamble + end-of-claims signature).
5. **Pre-Submission TIFF Check:** Local LibreOffice -> 300-DPI TIFF rendering is an essential smoke test, not a legal substitute for reviewing the **actual Patent Center pre-submission TIFF** introduced in August 2026 ([OG Notice Aug. 2026](https://www.uspto.gov/sites/default/files/documents/og-docx-update-aug2026.pdf)).
6. **Human-in-the-Loop Signature Gate:** Enforce a hard programmatic block preventing `filing_clean.docx`, `AIA/14` ADS, `SB/08`, or `§ 1.63` Declarations from leaving the pipeline with auto-generated `/Name/` strings; require genuine human signature execution (`§ 1.4(d)`) and ID.me-authenticated human submission.

---

## Primary Sources

- [USPTO DOCX Supported Font List (Nov. 6, 2023)](https://www.uspto.gov/sites/default/files/documents/DOCX_Supported_Font_List_11_6_2023.pdf)
- [USPTO DOCX Conversion Services Errors and Warnings](https://www.uspto.gov/sites/default/files/documents/DOCX_Feedback_Errors_and_Warnings.pdf)
- [USPTO DOCX Filing Tips and Best Practices (Oct. 8, 2024)](https://www.uspto.gov/sites/default/files/documents/DOCX_Filing_Tips_and_Best_Practices_October_8_2024.pdf)
- [USPTO DOCX Intake in Patent Center Quick Start Guide](https://www.uspto.gov/sites/default/files/documents/DOCX_QSG_Final.pdf)
- [USPTO File Patent Application Documents in DOCX](https://www.uspto.gov/patents/docx)
- [USPTO Patent Center Portal & Release Notes](https://www.uspto.gov/patents/apply/patent-center)
- [USPTO Official Gazette Notice: Update to Procedure for Filing Patent Applications in DOCX Format through Patent Center (Aug. 3, 2026)](https://www.uspto.gov/sites/default/files/documents/og-docx-update-aug2026.pdf)
- [USPTO Legal Framework for Patent Electronic System (Sept. 11, 2025)](https://www.uspto.gov/sites/default/files/documents/2025LegalFrameworkPES.pdf)
- [USPTO Fee Schedule — Current (Effective Jan. 19, 2025; Last Revised Nov. 1, 2026)](https://www.uspto.gov/sites/default/files/documents/USPTO-fee-schedule_current.pdf)
- [USPTO Quick Reference Guide to the FY2025 Patent Fee Setting Rule](https://www.uspto.gov/sites/default/files/documents/quick-reference-guide-to-the-fy2025-patent-fee-setting-rule.pdf)
- [USPTO Nonprovisional (Utility) Patent Application Filing Guide](https://www.uspto.gov/patents/basics/apply/utility-patent)
- [USPTO Forms for Patent Applications (SB/08, AIA/14)](https://www.uspto.gov/patents/apply/forms)
- [USPTO Getting Started: Patent Center New Users (ID.me)](https://www.uspto.gov/patents/apply/applying-online/getting-started-new-users)
- [USPTO MPEP § 608 — Disclosure](https://www.uspto.gov/web/offices/pac/mpep/s608.html)
- [USPTO OG Notice: Changes to Implement Patent Business Goals (Nov. 2, 1999; 37 CFR 1.52 paragraph numbering)](https://www.uspto.gov/web/offices/com/sol/og/1999/week44/patgol3.htm)
- [eCFR 37 CFR § 1.16 — National application filing, search, and examination fees](https://www.ecfr.gov/current/title-37/section-1.16)
- [eCFR 37 CFR § 1.4 — Nature of correspondence and signature requirements](https://www.ecfr.gov/current/title-37/section-1.4)
- [eCFR 37 CFR § 1.63 — Inventor's oath or declaration](https://www.ecfr.gov/current/title-37/section-1.63)
- [eCFR 37 CFR § 1.76 — Application data sheet](https://www.ecfr.gov/current/title-37/section-1.76)
- [eCFR 37 CFR § 1.84 — Standards for drawings](https://www.ecfr.gov/current/title-37/section-1.84)
- [eCFR 37 CFR § 11.18 — Signature and certificate for correspondence filed in the Office](https://www.ecfr.gov/current/title-37/section-11.18)
- [Ecma International: ECMA-376 Office Open XML File Formats (ISO/IEC 29500)](https://ecma-international.org/publications-and-standards/standards/ecma-376/)
- [Microsoft Learn: [MS-OE376] Part 4 §2.3.2.24, rFonts (Run Fonts)](https://learn.microsoft.com/en-us/openspecs/office_standards/ms-oe376/dcf1caba-49a9-40e3-ba36-32b9e205434f)
- [Microsoft Learn: [MS-OE376] Part 4 §7.1.2.77, oMath (Office Math)](https://learn.microsoft.com/en-us/openspecs/office_standards/ms-oe376/1d77457b-2884-4749-9b4a-c150ca13cc19)
- [Microsoft Learn: [MS-OE376] Part 4 §2.5.2.30, sdt (Block-Level Structured Document Tag)](https://learn.microsoft.com/en-us/openspecs/office_standards/ms-oe376/1aee8ae1-fe3a-4ca4-96f4-e416cf43e461)
- [Microsoft Docs: Creating Document Themes with OOXML (`theme1.xml` `<a:fontScheme>`)](https://learn.microsoft.com/en-us/previous-versions/office/developer/office-2007/cc964302(v=office.12)?redirectedfrom=MSDN)
- [Microsoft Learn: DocDefaults Class (`styles.xml` `<w:docDefaults>`)](https://learn.microsoft.com/en-us/dotnet/api/documentformat.openxml.wordprocessing.docdefaults?view=openxml-3.0.1)
- [Microsoft Learn: [MS-OVBA] Office VBA File Format Structure](https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-ovba/575462ba-bf67-4190-9fac-c275523c75fc)
- [IP India: The Patents Rules, 2003 — Rule 9 (Filing of documents and copies, etc.)](https://www.ipindia.gov.in/acts/patent-rules-2003/rule-8-2)
- [IP India: The Patents Rules, 2003 — Rule 13 (Specifications)](https://ipindia.gov.in/acts/patent-rules-2003/rule-13)
- [IP India: The Patents Rules, 2003 (Full PDF incl. Form 2 & Rule 14)](https://ipindia.gov.in/frontend/pdf/patents/rules/Indian_Patent_Rules_2003__1_.pdf)
- [IP India: Manual of Patent Office Practice and Procedure (§ 03.04.05)](https://ipindia.gov.in/frontend/pdf/patents/1_28_1_manual-of-patent-office-practice_and-procedure.pdf)
