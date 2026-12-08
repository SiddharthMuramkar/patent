# Parallel Search: optional public discovery, not drafting evidence

Verified 2026-12-08 from public documentation. No account, credential, or live Search API call used.

## Does the production drafting workflow need it?

No. The current [SPEC.md](https://github.com/SiddharthMuramkar/patent/blob/main/SPEC.md) excludes web retrieval from drafting and excludes prior-art search. The hosted drafting-model adapter is drafting’s only network path. Missing technical support becomes an inventor question, not a web lookup. The drafting workflow needs no Parallel dependency, secret, or MCP tool. Whether production includes a separate public-research feature remains an explicit scope decision.

## Direct Search API

| Item | Verified contract |
| --- | --- |
| Call and credential | JSON `POST https://api.parallel.ai/v1/search`, header `x-api-key: $PARALLEL_API_KEY`. The [quickstart](https://docs.parallel.ai/search/search-quickstart) uses a Parallel Platform key. The [stable endpoint](https://docs.parallel.ai/api-reference/search/web) replaces `/v1beta/search` for new integrations. |
| Python | [Official `parallel-web` package](https://pypi.org/project/parallel-web/): `from parallel import Parallel`; `Parallel().search(...)` reads `PARALLEL_API_KEY` via the client constructor. `AsyncParallel().search(...)` is the async equivalent. [SDK source and dependencies](https://github.com/parallel-web/parallel-sdk-python): Python ≥3.9; direct dependencies include `httpx`, `pydantic`, `anyio`, `typing-extensions`, `distro`, and `sniffio`. Direct HTTP needs no Parallel SDK. |
| Request sent to Parallel | `search_queries` is required (at least one short keyword query); `objective` is an optional goal in prose, recommended for relevance. Supported `mode` values are `turbo`, `fast`, `basic`, and `advanced` (default). Optional `session_id`, `client_model`, `max_chars_total`, and `advanced_settings` also cross the boundary when supplied. `max_results`, `source_policy` (e.g., domain restrictions), and `fetch_policy` belong under `advanced_settings`. This endpoint has no attachment field. Omitting `fetch_policy` searches the index without fetching source pages during the request, so excerpts can be stale or absent. [Request schema](https://docs.parallel.ai/api-reference/search/web.md), [advanced settings](https://docs.parallel.ai/search/advanced-search-settings#does-search-fetch-pages-live). |
| Response | `search_id`, `session_id` (generated or echoed), ranked `results`, optional `warnings` and `usage`. Each hit has a `url`, Markdown `excerpts`, and potentially a `title` and estimated `publish_date` (`YYYY-MM-DD`); that estimate is not a verified patent publication or priority date. [Response schema](https://docs.parallel.ai/api-reference/search/web.md). |

Parallel separately offers an [Extract API](https://docs.parallel.ai/extract/extract-quickstart) for supplied URLs and a [Search MCP](https://docs.parallel.ai/integrations/mcp/search-mcp) for assistants. Neither is needed. The MCP's access options are not the direct REST API's authentication or retention terms.

## Data handling

- The [Trust Center FAQ](https://trust.parallel.ai/faq) says Parallel stores queries, inputs and outputs, session and API-access information, and describes general retention as indefinite for support/debugging. The [standard Customer Terms, §§1 and 4](https://parallel.ai/customer-terms), effective November 10, 2026, permit use of inputs and outputs for training and improvement without linking them to an individual during training. Do not interpret the [product page's](https://parallel.ai/products/search) “No training” and “Zero data retention” labels as universal guarantees.
- [Scale Hybrid ZDR](https://parallel.ai/pricing) requires signing and account enablement; Parallel says synchronous Search retains no content once active. Enterprise retention is contract-specific. The [EU residency docs](https://docs.parallel.ai/resources/eu-data-residency) separately describe no content retention for contracted `basic` Search on `eu.parallel.ai`, with content-free operational metadata in the US. No plan, training exclusion, region, or account settings were verified here. Check the actual account agreement and endpoint before any later use; none of these options authorizes private drafting data for search.

## Discovery is not a patent corpus search

Parallel returns selected, relevance-ranked public-web hits. A domain allowlist narrows those hits, not the underlying coverage. A hit is a lead and no hits does not establish absence. A reproducible patent search logs the databases, queries, date, classifications, and documents reviewed; checks original publications and citations; and covers relevant domestic, foreign, and non-patent literature. [USPTO search strategy](https://www.uspto.gov/patents/search/patent-search-strategy) and [Patent Public Search](https://www.uspto.gov/patents/search/patent-public-search/faqs) illustrate this; [EPO Espacenet](https://www.epo.org/en/searching-for-patents/technical/espacenet) adds classification and family-citation tools; [WIPO PATENTSCOPE](https://www.wipo.int/en/web/patentscope/faqs_patentscope) supports PCT and participating collections, with IPC and multilingual search. These examples do not select a jurisdiction or draw a patentability conclusion.

## If separate public research is approved

Start with manual public research outside the drafting workspace; use Parallel only if a public-source lookup is needed. Show the exact objective, keywords, and any URL/filter to the user before sending. Use only explicitly approved, already-public, non-sensitive wording; never derive queries from private claims, notes, sketches, attachments, drafts, or internal identifiers. Check the original publisher. Save a separate research record with the approved query, retrieval time, `search_id` if available, original URL, publisher/title, verified publication date or unknown, pinpoint locator, and reviewer finding. Keep it out of `intake.json` and the claim-support map; it cannot resolve an inventor evidence gap or become approved drafting evidence automatically.
