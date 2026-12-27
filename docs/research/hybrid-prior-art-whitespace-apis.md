# Verify hybrid whitespace, prior-art, FTO, and Rule 56 IDS APIs (ODP, BigQuery, OPS, InPASS, Parallel)

## Executive Answer

A hybrid prior-art, freedom-to-operate (FTO), whitespace, and Rule 56 Information Disclosure Statement (IDS) pipeline cannot rely on a single patent or web API: **commercial FTO/prior-art automation requires pairing USPTO ODP, Google Patents Public Data on BigQuery, EPO OPS, and (if commercial global full-text is needed) a paid Lens.org or WIPO PATENTSCOPE contract**, while **IP India InPASS has no public API** (CAPTCHA-gated web UI only, requiring human-in-the-loop lookup or secondary `IN` feeds in WIPO/EPO/BigQuery).

For live product/whitespace web intelligence, **`api.parallel.ai` supports all modes** (Search, Extract, Tasks, FindAll, Monitor), whereas **`eu.parallel.ai` only supports Search (`turbo`/`fast`/`basic`) and Extract (`fast`)** with default Zero Data Retention (ZDR) — and crucially, **`api.parallel.ai` pay-as-you-go (`Launch`/`Build`) grants Parallel model-training rights with NO ZDR** until Scale Hybrid ZDR (signed ZDR addendum + account enablement) or Enterprise Strict ZDR is active. Moreover, sending unpublished US-origin invention disclosures to `eu.parallel.ai` crosses a **US-to-EU export-control boundary** (`35 U.S.C. 184`, `37 CFR 5.11`, `15 CFR 734.13`, `22 CFR 125.1`), making **deterministic query scrubbing + human query sign-off + a strict drafting-vs-search air-gap** mandatory to simultaneously satisfy export controls, prevent unlogged `37 CFR 1.56` IDS contamination, and avoid non-discountable **Jan 2025 `37 CFR 1.17(v)` IDS size fees ($200 / $500 / $800)**.

---

## Verified Findings

### 1. Patent & Literature APIs: Endpoints, Auth, Quotas, Rate Limits, Commercial Terms

| Platform | Primary Endpoints & Auth | Quotas & Rate Limits | Commercial Terms & Key Constraints |
| :--- | :--- | :--- | :--- |
| **USPTO ODP** | `api.uspto.gov/api/v1/patent/...` (`x-api-key` header; `USPTO.gov` + ID.me + MFA) | Burst: **1** concurrent req/key; **4–15 req/s** sequential; **5M/wk** Metadata, **1.2M/wk** PFW Docs, **20/yr** same-file Bulk | Free public API; mandatory 4 profile fields (effective Aug 18, 2026; keys deactivated after Oct 8, 2026 if missing) |
| **BigQuery Patents (IFI CLAIMS)** | `patents-public-data:patents.publications` (GCP BigQuery IAM/SQL) | **1 TiB/mo** free query scan, then **$6.25/TiB** (`us`/`eu` multi-region); up to 2,000 concurrent shared slots | **CC BY 4.0** (commercial use allowed w/ attribution); quarterly updates. Paid IFI Enrichments = weekly + commercial sub |
| **EPO OPS v3.2** | `ops.epo.org/3.2/auth/accesstoken` (OAuth 2.0 Client Credentials); `ops.epo.org/rest-services/...` | **4 GB/week** free (Mon–Sun GMT); **EUR 2,800/yr** flat >4 GB/wk; **~1 Mbit/s** (~450 MB/hr); dynamic throttling (1 req/s family) | German law; bulk mirroring prohibited; automation advised **19:00–07:00 GMT** & weekends |
| **IP India InPASS** | Web UI only (`iprsearch.ipindia.gov.in/PublicSearch/`) | **No official public API**; 6-char image/audio CAPTCHA on search | Cannot be reliably/legally automated; use human lookup or `IN` records in WIPO/EPO/BigQuery |
| **WIPO PATENTSCOPE** | Web UI (`patentscope.wipo.int`) or paid SOAP/Java Web Service | Web UI: **>10 search actions/min/IP** flagged; Webservice: **10 retrieval actions/min** per account **and single IP** | Web scraping strictly forbidden; Webservice **600 CHF/yr** (limited) or **2,000 CHF/yr** (full), 50% NPO discount |
| **Lens.org Patent API** | `POST/GET api.lens.org/patent/search`, `/patent/{lens_id}` (`Authorization: Bearer <token>`) | Dynamic via `x-rate-limit-*` headers; Patent PDF Trial = **5 req/min**, **1,000/mo** (ITK ref: 20k/mo, 10 req/min) | **14-day Trial = strictly NON-COMMERCIAL**; commercial R&D/FTO requires **Custom Access** contract |

#### 1.1 USPTO Open Data Portal (ODP) & Enriched Citations v3
- **Authentication & Mandatory Account Profile** ([ODP Getting Started](https://data.uspto.gov/apis/getting-started), [ODP Support FAQ](https://data.uspto.gov/support/faq)):
  - Requires a personal `USPTO.gov` account verified via **ID.me** with **MFA**, issuing one API key per ID.me identity (`x-api-key` HTTP header; `X-API-KEY` in OpenAPI `ApiKeyAuth`).
  - Effective **August 18, 2026**, four profile fields (Job Title, Organization Name, Organization Type, Intended Use) became mandatory; keys without completed fields are deactivated after **October 8, 2026** (returning `{"message":"Forbidden"}`).
- **Rate Limits & Weekly Quotas** ([ODP API Rate Limits](https://data.uspto.gov/apis/api-rate-limits), [ODP Support FAQ](https://data.uspto.gov/support/faq)):
  - **Concurrency / Burst**: Strictly **1** concurrent API call per API key; concurrent calls trigger `HTTP 429`.
  - **Sequential Rate**: **4 to 15 requests/second** depending on endpoint. On `429`, USPTO discourages tight retry loops and recommends waiting `>= 5 seconds` (Note: USPTO's own FAQ sample snippet uses `0.1s`, so implement exponential backoff `>= 5s` in production).
  - **Weekly Quotas** (reset Sunday 00:00 UTC): **5,000,000 calls/week** combined across Metadata Retrieval APIs; **1,200,000 calls/week** combined across Patent File Wrapper (PFW) Documents APIs.
  - **Bulk Datasets Downloads API**: **20 downloads/year** per API key for the same file (except XML files, which carry a higher limit), **5 files per 10 seconds** per IP, and signed redirect URLs expire in **5 seconds** (`curl -L` required).
- **Enriched Citations API v3 & PFW Migration** ([Enriched Citations Search](https://data.uspto.gov/apis/enriched-citations/search), [OpenAPI Spec](https://data.uspto.gov/swagger/oa-enriched-citations.yaml), [DH Decommission FAQ](https://data.uspto.gov/documents/documents/DH-Decommission-FAQ.pdf), [DH-to-ODP OA API Mapping](https://data.uspto.gov/documents/documents/DH-to-ODP-Office-Action-APIs-Mapping.pdf)):
  - Legacy Developer Hub (`developer.uspto.gov`) Enriched Citation v1/v2 decommissioned `2026-01-30`; Developer Hub v3 migrated `2026-03-24` and decommissioned `2026-05-29`.
  - **ODP Endpoints**:
    - `GET https://api.uspto.gov/api/v1/patent/oa/enriched_cited_reference_metadata/v3/fields`
    - `POST https://api.uspto.gov/api/v1/patent/oa/enriched_cited_reference_metadata/v3/records` (Solr/Lucene `criteria`, `start`, `rows`, `application/x-www-form-urlencoded`)
    - PFW application search: `POST/GET https://api.uspto.gov/api/v1/patent/applications/search`
  - **Coverage**: Office Actions mailed from **October 1, 2017 to 30 days prior** to the current date (refreshed daily), returning cited reference bibliographic metadata, claims cited against, and examiner-relied-upon passage citations.
- **Commercial Terms** ([USPTO Websites Terms of Use](https://www.uspto.gov/terms-use-uspto-websites)): Free public access; prohibits abusive/DoS-style web-UI scraping; USPTO reserves right to suspend/terminate accounts at sole discretion. No prohibition on commercial patent analytics/FTO via ODP APIs within rate/quota bounds.

#### 1.2 Google Patents Public Data on BigQuery (IFI CLAIMS)
- **Dataset & Update Cadence** ([Google Patents Public Datasets README](https://github.com/google/patents-public-data/blob/master/tables/dataset_Google%20Patents%20Public%20Datasets.md), [GCP Marketplace Listing](https://console.cloud.google.com/marketplace/product/google_patents_public_datasets/google-patents-public-data)):
  - Primary table: `patents-public-data:patents.publications` (90M+ worldwide bibliographic records + US full text), updated **quarterly**.
- **License**: **Creative Commons Attribution 4.0 International (CC BY 4.0)** from IFI CLAIMS Patent Services and Google — commercial use is explicitly permitted with attribution, provided "as-is".
- **BigQuery Compute Pricing** ([BigQuery Pricing](https://cloud.google.com/bigquery/pricing?hl=en), [BigQuery Analysis SKUs](https://cloud.google.com/skus?currency=USD&filter=Analysis%20BigQuery)):
  - Dataset storage is paid by Google; callers pay BigQuery analysis compute.
  - **Free tier**: **1 TiB/month** on-demand query processing + **10 GiB/month** active storage.
  - **On-demand above free tier**: **$6.25 per TiB** scanned (`us`/`eu` multi-regions; regional SKUs can be higher, e.g., `$7.50/TiB` in `asia-south1`), shared up to 2,000 concurrent slots. Capacity Editions start at `$0.04/slot-hour`.
- **Paid Enrichment Option** ([IFI CLAIMS Patent Data Enrichments](https://console.cloud.google.com/marketplace/details/google_patents_public_datasets/ifi-claims-patent-data-enrichments)): Separate GCP Marketplace product offering **weekly updates**, standardized assignee names, and integrated legal status under a commercial subscription with IFI CLAIMS.

#### 1.3 EPO Open Patent Services (OPS v3.2)
- **Authentication** ([OPS v3.2 Documentation v1.3.20](https://link.epo.org/web/searching-for-patents/data/en-ops-v3.2-documentation-version-1.3.20.pdf)): Anonymous access is disabled. Callers authenticate via **OAuth 2.0 Client Credentials** (`POST https://ops.epo.org/3.2/auth/accesstoken` with Base64 `ConsumerKey:ConsumerSecret`).
- **Quotas, Bandwidth, Throttling & Off-Peak Policy** ([EPO Fair Use](https://www.epo.org/en/service-support/ordering/fair-use), [EPO OPS Portal](https://www.epo.org/en/searching-for-patents/data/web-services/ops), [EPO OPS Traffic FAQ](https://www.epo.org/en/service-support/faq/searching-patents/open-patent-services/general-information/are-there-any)):
  - **Free tier**: **4 GB per calendar week** (Monday 00:00 to Sunday 24:00 GMT).
  - **Paying subscription**: Exceeding 4 GB/week requires a **EUR 2,800/year** flat-rate subscription (subject to invoicing/customer validation per [OPS Terms & Conditions](https://www.epo.org/en/service-support/ordering/terms-and-conditions/ops-terms-and-conditions)).
  - **Bandwidth ceiling**: **~1 Mbit/s** (~**450 MB/hour** rolling ceiling). Monitored via response headers `X-IndividualQuotaPerHour-Used`, `X-RegisteredQuotaPerWeek-Used`, `X-RegisteredPayingQuotaPerWeek-Used`, and `X-Rejection-Reason`.
  - **Dynamic per-minute throttling**: 3 load states (Idle / Busy / Overloaded) enforced across `search`, `retrieval`, `inpadoc`, `images`, `other` (e.g., **1 req/s** threshold for family actions; **10 searches/min/IP** baseline; Red state above 75% saturation).
  - **Off-peak schedule**: EPO recommends running automated/robot workloads **19:00–07:00 GMT** (FAQ notes busy working hours **07:00–19:00 CET**) or on **weekends**.
- **DOCDB / INPADOC Family & Legal Status Endpoints** ([OPS v3.2 Documentation v1.3.20](https://link.epo.org/web/searching-for-patents/data/en-ops-v3.2-documentation-version-1.3.20.pdf), [EPO DOCDB](https://www.epo.org/en/searching-for-patents/data/bulk-data-sets/docdb), [EPO INPADOC](https://www.epo.org/en/searching-for-patents/data/bulk-data-sets/inpadoc)):
  - Family & legal status: `GET/POST http://ops.epo.org/rest-services/family/{publication|application|priority}/{docdb|epodoc}/{input}[/biblio,legal]` — returns the **INPADOC extended patent family** (priority-linked counterparts worldwide), `exchange-document` bibliographic records, and `ops:legal` INPADOC legal status events across 50+ patent authorities (INPADOC database updated weekly on Thursdays). Standalone endpoints `/published-data/...` and `/legal/...` also exist.
- **Legal Terms** ([OPS Terms & Conditions](https://www.epo.org/en/service-support/ordering/terms-and-conditions/ops-terms-and-conditions)): Governed by German law (Munich arbitration); prohibits bulk database replication/mirroring (use EPO Bulk Data Dissemination Service instead).

#### 1.4 IP India InPASS & WIPO PATENTSCOPE
- **IP India InPASS** ([IP India InPASS Search](https://iprsearch.ipindia.gov.in/PublicSearch/), [IP India InPASS Guide](https://ipindia.gov.in/pages/patents/learn/public-search/inpass)):
  - Direct HTML inspection confirms **no official public REST or SOAP API**. Access is exclusively through the web portal (`Published` / `Granted` tabs + Dynamic Utilities) gated by a mandatory 6-character image/audio **CAPTCHA** (`/PublicSearch/Captcha/GetCaptchaImage`, `CaptchaText`).
  - **Architectural consequence**: Do not attempt CAPTCHA bypassing or brittle UI scraping. Use human-in-the-loop InPASS lookups for authoritative Indian Register/Status verification, backed by secondary `IN` feeds in WIPO PATENTSCOPE (**752,286** `IN` records per WIPO collection index, updated twice monthly), EPO DOCDB/INPADOC, and Google Patents BigQuery.
- **WIPO PATENTSCOPE** ([WIPO Data Index](https://www.wipo.int/en/web/patentscope/data/index), [WIPO Data Terms (Nov 12, 2025)](https://www.wipo.int/en/web/patentscope/data/terms), [PATENTSCOPE Portal Terms](https://www.wipo.int/en/web/patentscope/data/terms_patentscope)):
  - **Free Web Portal**: Strictly prohibits automated queries, bulk downloads, and scraping; **>10 search-related actions/min/IP** is treated as excessive traffic.
  - **Paid Programmatic API (Java/SOAP Web Service)**: No free API tier. Conditional-use annual subscriptions cost **600 CHF/calendar year** (PCT Webservice limited access) or **2,000 CHF/calendar year** (PCT Webservice full access; 50% discount for non-profits; bulk SFTP PCT-Biblio = 3,900 CHF/yr).
  - **Technical & Conditional Use Limits**: Capped at **10 retrieval-related actions per minute** per subscriber account **and single IP address** (distributing one account across multiple IPs to raise throughput is a contract breach); conditional-use terms require anti-bulk-download protections in end-user apps and restricting redistribution to identified users.

#### 1.5 Lens.org Patent API
- **Endpoints & Family Support** ([Lens API Getting Started](https://docs.api.lens.org/getting-started.html), [Lens Knowledge Base](http://support.lens.org/knowledge-base/lens-patent-and-scholar-api/)):
  - `POST/GET https://api.lens.org/patent/search`, `GET https://api.lens.org/patent/{lens_id}`, `GET https://api.lens.org/schema/patent`, `GET https://api.lens.org/subscriptions/patent_api/usage`, plus Patent PDF API (`Authorization: Bearer <token>` or `?token=`). Supports `SIMPLE_FAMILY` / `EXTENDED_FAMILY` grouping and `scroll_id` pagination.
- **Confirmed Non-Commercial 14-Day Trial Restriction** ([Lens API Terms](https://about.lens.org/lens-api/), [Lens API Terms of Use v2026.06.01](https://about.lens.org/lens-api-terms-of-use/)):
  - Trial Access requires manual approval (official email, affiliation, use-case review), lasts **14 days** from approval, and is explicitly restricted to **non-commercial evaluation / limited academic use** (`"trial access does not include commercial permissions"`).
  - **"Commercial Use" is broadly defined** as *"any use of Lens data that results in a business or corporate outcome – financial or otherwise"*, explicitly including **commercial R&D, consultancy reports, data services/products, and investment decisions**. Commercial prior-art/FTO use therefore requires a negotiated **Custom Access** subscription (`subscriptions@lens.org`).
  - **Rate-limit note**: Lens publishes Patent PDF API Trial limits (`5 req/min`, `1,000 req/month`) and Institutional benchmarks (Institutional Toolkit: `20,000 req/mo`, `500 records/req`, `10 req/min`; Institutional User: `5,000 req/mo`, `100 records/req`, `10 req/min`), while runtime Patent Search API Trial caps are communicated dynamically via `x-rate-limit-remaining-request-per-minute`, `x-rate-limit-remaining-request-per-month`, and `x-rate-limit-remaining-record-per-month` headers (requires live verification upon token issuance).

---

### 2. Parallel Web SDK (`api.parallel.ai` vs `eu.parallel.ai`), ZDR, Training & Export Controls

#### 2.1 Mode Availability, Endpoints, Pricing & Rate Limits
Verified from Parallel's primary docs ([Rate Limits](https://docs.parallel.ai/getting-started/rate-limits.md), [Pricing](https://docs.parallel.ai/getting-started/pricing.md), [Search Modes](https://docs.parallel.ai/search/modes.md), [Extract Modes](https://docs.parallel.ai/extract/modes.md), [FindAll Pricing](https://docs.parallel.ai/resources/findall-generator-pricing.md), [Monitor Quickstart](https://docs.parallel.ai/monitor-quickstart.md), [EU Data Residency](https://docs.parallel.ai/resources/eu-data-residency.md)):

| Capability | `https://api.parallel.ai` (US Default) | `https://eu.parallel.ai` (EU Residency) | Default Rate Limit & Pricing |
| :--- | :--- | :--- | :--- |
| **Search (`POST /v1/search`)** | Supported: `turbo`, `fast`, `basic`, `advanced` (default) | **Partial**: MUST pass `"turbo"`, `"fast"`, or `"basic"` (omitting defaults to `advanced` -> **HTTP 422**). Max 20 results/req; EU index only (no live fetches) | **600 req/min** (Scale: **3,000 req/min**, excl. `turbo`). `$1/1k` (`turbo`/`fast`), `$5/1k` (`basic`/`advanced`). Put `max_results`, `source_policy`, `fetch_policy` inside `advanced_settings` (top-level -> 422) |
| **Extract (`POST /v1/extract`)** | Supported: `fast` (default), `advanced` | **Partial**: `fast` only (omit or `"fast"`); max 20 URLs/req; `timeout_seconds: 0` for cache-only | **600 req/min** (`120 req/min` `advanced`; Scale: **3,000 req/min**). `$1/1k URLs` (`fast`), `$5/1k URLs` (`advanced`) |
| **Tasks (`POST /v1/tasks/runs`, `/groups`)** | Supported (async deep research & enrichment) | **Unsupported** (returns error, never forwarded to US) | **2,000 req/min**. Processors: `lite` ($5/1k) -> `core` ($25/1k) -> `pro` ($100/1k) -> `ultra8x` ($2,400/1k) |
| **FindAll (`POST /v1beta/findall/runs`)** | Supported (`/v1beta` only; plus `ingest`, `entity-search`) | **Unsupported** | **300 req/hour** (`Entity Search` **600 req/min** at `$5/1k`). `base` `$0.25/run + $0.03/match` + enrichments |
| **Monitor (`POST /v1/monitors`)** | Supported (`1h`, `1d`, `1w`; webhooks `monitor.event.detected`) | **Unsupported** | **300 req/min** (`1,000/1k` checks `$3–$25` for `lite`/`base`/`core`; `/v1alpha/monitors` EOL **2027-06-30**) |

- **EU Residency Leakage Caveat** ([EU Data Residency](https://docs.parallel.ai/resources/eu-data-residency.md)): Setting `PARALLEL_BASE_URL=https://eu.parallel.ai` works with any API key (~1 hr activation on new keys; no Enterprise tier needed) and keeps Search/Extract queries, objectives, results, and model inference in the EU with zero retention. **However**: (1) billing, metrics, and edge logs run in the US (carrying no request/response content), and (2) **Extract cache lookups & live fetches query Parallel's public page cache outside the EU by sending the target URL** (though objective/processing remain in the EU and URLs are not saved under ZDR).

#### 2.2 Default ZDR vs Training Terms & US ZDR Triggers
Verified from [Parallel Customer Terms (Nov 10, 2026)](https://parallel.ai/customer-terms), [Parallel FAQs](https://docs.parallel.ai/resources/faqs.md), [Scale Plan](https://parallel.ai/blog/scale-plan), [Pricing](https://parallel.ai/pricing), [Data Connectors](https://docs.parallel.ai/resources/data-connectors), and [GCP Marketplace Integration](https://docs.parallel.ai/integrations/google-cloud-marketplace):
1. **Standard US (`Launch` / `Build` Pay-As-You-Go on `api.parallel.ai`) — NO ZDR & Training Permitted**: Under Customer Terms § 4(b) (effective Nov 10, 2026), Customer grants Parallel a perpetual, sublicensable license to Customer IP, and Parallel **may use Customer IP (inputs and outputs, unlinked from individuals) to train and improve ML/AI models**.
2. **EU Endpoint (`eu.parallel.ai`) — Default ZDR**: Search and Extract request/response content is not retained and is excluded from model training (execute a DPA if Personal Data is sent).
3. **Scale Plan US Trigger (`$1,000/mo` or `$10,000/yr`) — Hybrid ZDR**: ZDR is **NOT automatic on purchase**; it triggers **only after the customer signs the ZDR agreement in Platform Billing and Parallel enables ZDR on the account**. Sync APIs (Search, Extract) retain zero request content; Async APIs (Tasks) retain request content for **up to 8 days**; live calls to non-ZDR data connectors are blocked/rejected.
4. **Enterprise Plan US Trigger — Strict ZDR**: Custom contract triggers **Strict ZDR** (async APIs retain request content for **max 60 seconds** or custom contracted window; excluded from model training; SOC 2 Type II, custom MSA/DPA/SLA). Alternatively, **Google Cloud Marketplace (`Parallel Web Search for Grounding - ZDR`)** offers request-level ZDR via `enable_zero_data_retention: true`.

#### 2.3 US-to-EU Export-Control Boundary
Routing queries containing unpublished US-origin technical data to `eu.parallel.ai` **solely to obtain free EU ZDR creates an export-control violation risk**:
- **Export Definition (`15 CFR 734.13(a)(1)`)**: Transmitting or releasing technology or technical data out of the United States *"in any manner"* (including API requests to EU servers) is an **export**.
- **USPTO Foreign Filing License (`35 U.S.C. 184`, `37 CFR 5.11(a)–(c)`, `37 CFR 5.19(a)`, `15 CFR 734.3(b)(1)(v)`)**: Exporting technical data for inventions made in the US (where no US application has been on file for `>= 6 months`, or under a secrecy order) is restricted. A Foreign Filing License under `37 CFR 5.11` authorizes exports **for preparing, filing, and prosecuting foreign patent applications** — it does **not** blanket-authorize sending unpublished, EAR/ITAR-controlled engineering specs to a foreign commercial AI/search endpoint for general R&D or whitespace research.
- **EAR & ITAR Exclusion Scope (`15 CFR 734.3(b)(3)`, `15 CFR 734.7`, `22 CFR 125.1(b)`)**: Information already **"published"** or appearing in open/published patent applications at any patent office (unless under secrecy order) is excluded from EAR; **unpublished** invention disclosures, source code, or defense-article technical data remain fully subject to **EAR (`15 CFR 730–774`)** and **ITAR (`22 CFR 120–130`, esp. `22 CFR 125`)**.
- **Architectural Rule**: Never transmit unpublished US-origin invention disclosures to `eu.parallel.ai` (or any non-US region) without export classification / Foreign Filing License coverage. Run **US Enterprise Strict ZDR (`api.parallel.ai`)** for sensitive commercial web queries, AND scrub every outbound query to generic public keywords/CPC codes first.

---

### 3. Compliance Pipeline: Scrubbing, Rule 56 Air-Gap, Jan 2025 IDS Fees, Form 3 & Whitespace

#### 3.1 Deterministic Query-Scrubbing & Human Query Sign-Off
1. **Deterministic Redaction Gate (Pre-Egress)**: Before any search string leaves the local boundary (for ODP, BigQuery, OPS, Lens, or Parallel), deterministically strip/reject unpublished claim drafts, inventor names, internal project codenames, non-public test parameters, customer PII, and export-controlled thresholds; convert concepts into abstracted functional keywords, CPC/IPC symbols, and public competitor/product category terms.
2. **Human Query Sign-Off**: Require attorney/searcher approval of the exact sanitized query payload + target endpoint residency/ZDR profile before dispatch (`api.parallel.ai` under Standard terms must be hard-blocked for any confidential/pre-filing workflow).

#### 3.2 Drafting-vs-Search Air-Gap & `37 CFR 1.56` Exposure Control
- Under **`37 CFR 1.56(a)–(c)`** ([eCFR § 1.56](https://www.ecfr.gov/current/title-37/chapter-I/subchapter-A/part-1/subpart-B/subject-group-ECFR81a4b9fa79b5b2a/section-1.56), `MPEP 2001`, `MPEP 2004`, `MPEP 609`), the duty of candor binds (1) each inventor, (2) each prosecuting/preparing attorney or agent, and (3) every person **"substantively involved"** in preparation/prosecution associated with inventor/applicant/assignee. Under `MPEP 609 ¶ 13.09`, knowledge attaches upon discovery in association with the application, and non-English references require a concise explanation of relevance (`§ 1.98(a)(3)(i)`) plus any existing translation in possession/control (`§ 1.98(a)(3)(ii)`).
- **Why an Air-Gap is Essential**: Streaming unlogged automated API hits (hundreds of borderline FTO/whitespace/prior-art hits) straight into the inventors' or drafting counsel's workspace triggers `§ 1.56(c)` knowledge on noisy corpora — either forcing massive, expensive IDSs (triggering `§ 1.17(v)` size fees and foreign translation costs) or creating inequitable-conduct exposure if material items are silently omitted.
- **Partitioned Workflow**:
  1. **Search Sandbox (Air-Gapped)**: Search analyst / automated pipeline executes sanitized queries, deduplicates by publication/family (`DOCDB`/`EPODOC`), and logs full provenance in an isolated search ledger **outside** the drafting environment.
  2. **Attorney Materiality Triage**: Patent counsel screens hits for `§ 1.56(b)` non-cumulative materiality (prima facie unpatentability or refuting applicant's position) and crosses only curated references across the boundary into the **IDS Ledger**.
  3. **Rule `1.97(h)` Protection**: File curated citations explicitly without admitting materiality ([37 CFR 1.97(h)](https://www.ecfr.gov/current/title-37/chapter-I/subchapter-A/part-1/subpart-B/subject-group-ECFR81a4b9fa79b5b2a/section-1.97)).

#### 3.3 Jan 2025 `37 CFR 1.17(v)` Flat IDS Size Fees & `37 CFR 1.98(a)(4)` Written Assertion
Under the USPTO FY 2025 Patent Fee Final Rule (`89 FR 91898`, Nov 20, 2024, **effective Jan 19, 2025**; `PTO/SB/08C` Jan 2025; QPIDS FAQ):
- **Flat Tiered Cumulative Fees (NO Small or Micro Entity Discount — AIA § 10(b) excludes IDS size fees)**:
  - `37 CFR 1.17(v)(1)`: **> 50 to <= 100** cumulative items = **$200**
  - `37 CFR 1.17(v)(2)`: **> 100 to <= 200** cumulative items = **$500** (less prior `(v)(1)` payments in the same application)
  - `37 CFR 1.17(v)(3)`: **> 200** cumulative items = **$800** (less prior `(v)(1)`/`(v)(2)` payments in the same application)
  - Additive to any `§ 1.17(p)` timing fee; applies to all IDSs filed under `§ 1.97` on/after Jan 19, 2025 (including QPIDS and pre-2025-filed applications crossing a threshold on/after Jan 19, 2025).
- **Counting Rules**:
  - Cumulative per application; **does NOT reset on RCE**; **DOES reset to zero** in continuations, divisionals, CIPs, CPAs, and reissues (parent citations are considered per `MPEP 609.02` and do NOT count toward the child's threshold *unless* applicant re-lists them on a child IDS!).
  - Duplicate citations within the same or multiple IDSs in the same application **count every time** (unless an earlier listing was unconsidered for non-compliance and re-submitted). Automated exact-publication deduplication prior to `SB/08` generation directly prevents double-counting.
- **Mandatory Written Assertion (`37 CFR 1.98(a)(4)`)**: Every IDS filed on/after Jan 19, 2025 must include a written assertion stating either that the applicable `§ 1.17(v)` fee accompanies the IDS or that no `§ 1.17(v)` fee is required. **General/blanket deposit account authorizations are NON-COMPLIANT** (`PTO/SB/08C`); the exact dollar amount must be computed and specified. Missing/non-compliant assertion -> examiner refuses to consider the IDS (`§ 1.97(i)`).

#### 3.4 India Form 3 (§ 8) Counterpart-Tracking Parity
Under **Patents Act, 1970 § 8** and **Patents Rules, 2003 Rule 12** (as amended by **Patents (Amendment) Rules, 2024**, effective **March 15, 2024**, Gazette notification & `Form_3.pdf`):
- **Rule 12(1A)**: Initial Form 3 due within **6 months** of the Indian filing date (for PCT national phase, measured from the Indian national-phase filing date).
- **Rule 12(2) (2024 Amendment)**: Rolling 6-month Form 3 updates are **abolished**; a single consolidated updated Form 3 is due within **3 months from issuance of the First Statement of Objections / FER** (`Rule 24B(3)` or `Rule 24C(8)`).
- **Rule 12(3)–(4) (2024 Amendment)**: Automatic submission of foreign office actions under § 8(2) is replaced; the Controller may inspect accessible databases (e.g., WIPO CASE/IP5) and, for reasons recorded in writing, direct a fresh Form 3 within **2 months**. Extensions up to **3 months** require **Form 4** (`Rule 12(5)`).
- **Automation Parity**: Polling **EPO OPS `/family/{...}/biblio,legal`** + **USPTO ODP PFW** + **WIPO PATENTSCOPE** auto-populates Form 3's exact fields (`Country`, `Date of application`, `Application No.`, `Status`, `Date of publication`, `Date of disposal`), prevents § 25 / § 64(1)(m) non-disclosure revocation risk, and bidirectionally triggers US `37 CFR 1.97(d)(1)` 3-month foreign-citation alerts for counterpart office actions.

#### 3.5 Hybrid Whitespace & Commercial-Product Detectability Workflow
1. **Patent Landscape & Citation-Gap Extraction**: Query **BigQuery `patents-public-data`** for CPC/IPC density, assignee portfolios, and temporal claim whitespace; enrich with **EPO OPS** INPADOC legal status (lapsed/expired vs. active) and **USPTO ODP Enriched Citations v3** (`§102`/`§103` examiner passage mappings).
2. **Commercial Detectability & Product Mapping**: Pass sanitized feature-detectability descriptors (avoiding unpublished disclosures) through **Parallel** (US Enterprise Strict ZDR `api.parallel.ai` for async workflows, or `eu.parallel.ai` only for non-US-export-controlled Search/Extract):
   - **`FindAll` (`POST /v1beta/findall/runs`)**: Discover shipping products, OEMs, SKUs, and technical datasheets matching candidate claim elements.
   - **`Search` + `Extract` (`POST /v1/search`, `/v1/extract`)**: Retrieve public specs, API docs, FCC filings, teardowns, and standards docs to evaluate **detectability** (can infringement be observed from public artifacts without reverse-engineering private servers?).
   - **`Task` (`POST /v1/tasks/runs`)** & **`Monitor` (`POST /v1/monitors`)**: Generate structured element-by-element evidence matrices and track competitor product launches or spec drift on `1d`/`1w` schedules.

---

## Risks, Gotchas & Verification Checks

1. **Parallel ZDR & Endpoint Traps**:
   - **Gotcha**: Calling `api.parallel.ai` on `Launch`/`Build` tiers leaks inputs/outputs into Parallel's ML training corpus (`Customer Terms § 4(b)`). Calling Scale without completing the Billing ZDR addendum + Parallel account activation leaves ZDR **inactive**.
   - **Gotcha**: Calling `eu.parallel.ai/v1/search` without explicit `"mode": "turbo"|"fast"|"basic"` defaults to `"advanced"` and fails with **`HTTP 422`**. Calling Tasks, FindAll, or Monitor on `eu.parallel.ai` fails unconditionally. Putting `max_results`/`source_policy`/`fetch_policy` at top level of `/v1/search` instead of `advanced_settings` returns **`HTTP 422`**.
   - **Check**: Assert `PARALLEL_BASE_URL` + ZDR contract verification in CI startup; verify `eu.parallel.ai` never receives unpublished US-origin disclosures (`35 U.S.C. 184`, `15 CFR 734.13`, `22 CFR 125.1`).
2. **USPTO ODP Operational Traps**:
   - **Gotcha**: Parallel requests sharing one API key fail immediately (**burst limit = 1**). Signed bulk download URLs expire in **5 seconds**. Incomplete USPTO.gov profile fields cause `{"message":"Forbidden"}` after **Oct 8, 2026**.
   - **Check**: Enforce a per-key mutex/queue (`concurrency = 1`, `>= 5s` backoff on `HTTP 429`), follow redirects (`curl -L`), and validate all 4 USPTO.gov profile fields on team service accounts.
3. **EPO OPS & WIPO Single-IP / Off-Peak Traps**:
   - **Gotcha**: EPO OPS free tier caps at **4 GB/week** and **~1 Mbit/s (~450 MB/hr)**; heavy daytime polling triggers Red dynamic throttling. WIPO PATENTSCOPE paid Webservice strictly ties **10 retrieval actions/min** to **both account AND single IP** (multi-IP fanning breaches contract).
   - **Check**: Inspect EPO `X-RegisteredQuotaPerWeek-Used` / `X-IndividualQuotaPerHour-Used` headers, schedule bulk family syncs during **19:00–07:00 GMT** / weekends, and pin WIPO Webservice egress to one static NAT IP.
4. **Lens.org Non-Commercial & Unverified Trial Rate Numbers**:
   - **Gotcha**: Using a free 14-day Lens Trial token inside any corporate FTO/R&D or commercial SaaS workflow violates Lens Terms (`Trial = non-commercial only`). Exact numeric Patent Search API Trial caps (`req/min`, `req/month`) are **not published in `getting-started.html`** and must be verified live from `x-rate-limit-*` response headers upon token approval.
   - **Check**: Gate Lens API calls behind a Custom Commercial Access license; dynamically parse `x-rate-limit-remaining-*` headers.
5. **IDS Size-Fee & Air-Gap Compliance Traps**:
   - **Gotcha**: Re-listing parent references in a child continuation IDS or submitting duplicate publication numbers in the same application **consumes `37 CFR 1.17(v)` count slots** (`$200/$500/$800`, **no entity discount**). Blanket deposit account language violates `37 CFR 1.98(a)(4)` and causes examiner non-consideration.
   - **Check**: Implement a pre-filing IDS calculator asserting: (a) exact publication + kind/country deduplication, (b) child-app exclusion of MPEP 609.02 parent-considered refs unless explicitly opted in, (c) exact cumulative count (`0–50`, `51–100`, `101–200`, `>200`), (d) exact dollar amount + mandatory `§ 1.98(a)(4)` written assertion, and (e) strict DB/workspace separation between Search Sandbox and Drafting Workspace.
6. **IP India InPASS Automation Trap**:
   - **Gotcha**: No official API exists; CAPTCHA-protected UI cannot be scraped in compliant pipelines.
   - **Check**: Route India Form 3 & legal-status automation through WIPO PATENTSCOPE / EPO INPADOC + mandatory human InPASS verification before Form 3 filing.

---

## Primary Sources

1. USPTO Open Data Portal — API Rate Limits: https://data.uspto.gov/apis/api-rate-limits
2. USPTO Open Data Portal — Getting Started & Authentication: https://data.uspto.gov/apis/getting-started
3. USPTO Open Data Portal — Support FAQ (Profile mandate, quotas, single ID.me key): https://data.uspto.gov/support/faq
4. USPTO Open Data Portal — Enriched Citations API v3 Search: https://data.uspto.gov/apis/enriched-citations/search
5. USPTO Open Data Portal — Office Action Enriched Citations OpenAPI Spec: https://data.uspto.gov/swagger/oa-enriched-citations.yaml
6. USPTO Open Data Portal — Developer Hub Decommission FAQ: https://data.uspto.gov/documents/documents/DH-Decommission-FAQ.pdf
7. USPTO Open Data Portal — Developer Hub to ODP Office Action APIs Mapping: https://data.uspto.gov/documents/documents/DH-to-ODP-Office-Action-APIs-Mapping.pdf
8. USPTO Websites Terms of Use: https://www.uspto.gov/terms-use-uspto-websites
9. Google Patents Public Datasets Table Documentation (IFI CLAIMS / CC BY 4.0): https://github.com/google/patents-public-data/blob/master/tables/dataset_Google%20Patents%20Public%20Datasets.md
10. Google Cloud Marketplace — Google Patents Public Data: https://console.cloud.google.com/marketplace/product/google_patents_public_datasets/google-patents-public-data
11. Google Cloud Marketplace — IFI CLAIMS Patent Data Enrichments: https://console.cloud.google.com/marketplace/details/google_patents_public_datasets/ifi-claims-patent-data-enrichments
12. Google Cloud BigQuery Pricing: https://cloud.google.com/bigquery/pricing?hl=en
13. Google Cloud BigQuery Analysis SKUs: https://cloud.google.com/skus?currency=USD&filter=Analysis%20BigQuery
14. EPO Open Patent Services (OPS) Overview: https://www.epo.org/en/searching-for-patents/data/web-services/ops
15. EPO Fair Use Charter (4 GB/wk, 1 Mbit/s, EUR 2,800/yr): https://www.epo.org/en/service-support/ordering/fair-use
16. EPO OPS v3.2 Reference Guide (Version 1.3.20): https://link.epo.org/web/searching-for-patents/data/en-ops-v3.2-documentation-version-1.3.20.pdf
17. EPO OPS FAQ — Traffic Limits & Busy Working Hours: https://www.epo.org/en/service-support/faq/searching-patents/open-patent-services/general-information/are-there-any
18. EPO OPS Terms and Conditions: https://www.epo.org/en/service-support/ordering/terms-and-conditions/ops-terms-and-conditions
19. EPO Bulk Data Sets — DOCDB & INPADOC: https://www.epo.org/en/searching-for-patents/data/bulk-data-sets/docdb and https://www.epo.org/en/searching-for-patents/data/bulk-data-sets/inpadoc
20. IP India InPASS Public Search Portal & Guide: https://iprsearch.ipindia.gov.in/PublicSearch/ and https://ipindia.gov.in/pages/patents/learn/public-search/inpass
21. WIPO PATENTSCOPE Data Services Index: https://www.wipo.int/en/web/patentscope/data/index
22. WIPO PATENTSCOPE Terms and Conditions for Data Products (Nov 12, 2025): https://www.wipo.int/en/web/patentscope/data/terms
23. WIPO PATENTSCOPE Web Portal Terms of Use: https://www.wipo.int/en/web/patentscope/data/terms_patentscope
24. The Lens API Docs — Getting Started & Rate Limiting Headers: https://docs.api.lens.org/getting-started.html
25. The Lens API Terms of Use & Commercial Definition (v2026.06.01): https://about.lens.org/lens-api/ and https://about.lens.org/lens-api-terms-of-use/
26. The Lens Knowledge Base — Patent & Scholar API Reference: http://support.lens.org/knowledge-base/lens-patent-and-scholar-api/
27. Parallel Docs — Rate Limits, Pricing, Search Modes, Extract Modes, FindAll Pricing, Monitor Quickstart: https://docs.parallel.ai/getting-started/rate-limits.md, https://docs.parallel.ai/getting-started/pricing.md, https://docs.parallel.ai/search/modes.md, https://docs.parallel.ai/extract/modes.md, https://docs.parallel.ai/resources/findall-generator-pricing.md, and https://docs.parallel.ai/monitor-quickstart.md
28. Parallel Docs — EU Data Residency (`eu.parallel.ai`): https://docs.parallel.ai/resources/eu-data-residency.md
29. Parallel Docs — FAQs, Data Connectors & GCP Marketplace ZDR: https://docs.parallel.ai/resources/faqs.md, https://docs.parallel.ai/resources/data-connectors, and https://docs.parallel.ai/integrations/google-cloud-marketplace
30. Parallel Customer Terms (Nov 10, 2026), Scale Plan & Pricing: https://parallel.ai/customer-terms, https://parallel.ai/blog/scale-plan, and https://parallel.ai/pricing
31. US Export Control & Foreign Filing Statutes/Regulations: `35 U.S.C. 184`, `37 CFR 5.11`, `37 CFR 5.19`, `15 CFR 734.3`, `15 CFR 734.7`, `15 CFR 734.13`, `22 CFR 125.1(b)`
32. USPTO Final Rule — FY 2025 Patent Fees (`89 FR 91898`, Nov 20, 2024; eff. Jan 19, 2025), `37 CFR 1.17(v)`, `37 CFR 1.98(a)(4)`, `PTO/SB/08C` (Jan 2025)
33. USPTO Duty of Disclosure & IDS Regulations: `37 CFR 1.56` (https://www.ecfr.gov/current/title-37/chapter-I/subchapter-A/part-1/subpart-B/subject-group-ECFR81a4b9fa79b5b2a/section-1.56), `37 CFR 1.97` (https://www.ecfr.gov/current/title-37/chapter-I/subchapter-A/part-1/subpart-B/subject-group-ECFR81a4b9fa79b5b2a/section-1.97), `MPEP 609`, `MPEP 2001`, `MPEP 2004`
34. India Patents Act, 1970 (§ 8, § 25, § 64(1)(m)) & Patents (Amendment) Rules, 2024 (Rule 12 & `Form_3.pdf`, eff. Mar 15, 2024 via `ipindia.gov.in`)
