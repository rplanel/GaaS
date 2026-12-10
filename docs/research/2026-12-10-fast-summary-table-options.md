# A faster summary table: where the time goes, and whether Meilisearch helps

Research note, 2026-12-10, for #289. It is read-only groundwork, so nothing here is decided.

**The question.** The maintainer asked: "Is there a better solution for a summary table that is fast with all its features? Could Meilisearch for the search be part of the solution?" The features to keep are the ones the summary table has today: a summary in every column header (a histogram for numbers, top-categories bars for text), crossfiltering between headers (brush a histogram, pick a category), a free-text search box that matches substrings across all text columns, sorting, a virtualised rows view, keyboard filters, and sibling plots that share the same filters. The benchmark behind the question is `pnpm benchmark:summary-table` (MR !294). Its numbers are quoted in the brief and not repeated here, except where a section needs one.

**What this pass adds.** It reads the code that runs the measured steps (GaaS's engine and Mosaic 0.35.1), runs one small native-DuckDB experiment on the benchmark's own table, and checks each candidate against its first-party docs. The earlier note, [`2026-12-03-observable-style-summary-header-table.md`](2026-12-03-observable-style-summary-header-table.md), covers the summary-header pattern and quak, and this one does not repeat it. ADR 0011 records the decision this note questions.

**Citation conventions.**

- GaaS code is cited as `path:line` at `a5e1a4d34b`, the head of branch `289-summary-table-benchmark`. `b5e71059bd` is the throwaway spike commit that added the server connector the benchmark's "server" column used.
- Installed packages are cited by their path under `node_modules/.pnpm/`: `@uwdata/mosaic-core@0.35.1` (shortened to `mosaic-core@0.35.1:src/…`) and `@duckdb/duckdb-wasm@1.33.1-dev114.0` (shortened to `duckdb-wasm@1.33.1-dev114.0:…`).
- Mosaic's unreleased `main` branch is cited as `mosaic@e5ad604:path`. It was read from a shallow clone of `github.com/uwdata/mosaic` made on 2026-12-10, at head `e5ad604` (2026-12-10), with history back to tag `v0.35.1` (`b558b19`, 2026-11-16).
- Web pages were read on 2026-12-10, and each is cited by URL where it is used.
- **Measured here** marks a number from the experiment in section 0. **Estimate** marks an inference from numbers measured on another engine. **Unverified** marks a claim that no primary source settled.

## Answer

**Is there a better solution?** No other product does all of this faster without new problems. The measured slowness has three causes, and each has a fix inside the current stack:

1. **Search runs a full substring scan once per column summary.** On a stored copy of the 2.09-million-row table, natively and single-threaded, 43 summary queries filtered by `contains()` took **8.1 s**. Finding the matching rows once and then filtering the 43 queries by those row ids took **0.29 s** in total, with the same substring meaning (section 1.5, measured here). DuckDB-WASM is slower than native DuckDB, but the ratio should carry over.
2. **A category pick pays for Mosaic's pre-aggregation at the moment of the pick.** In Mosaic 0.35.1, each pre-aggregation build is an `exec` that blocks every other query until it finishes. Histograms start their builds on hover, but GaaS's category summaries never do, so the first pick waits behind the serial builds (section 2.1). Mosaic's `main` branch has already reworked this, but it is not released.
3. **A single-threaded WebAssembly engine.** The server connector that ADR 0011 "kept for later" is the one engine change with a measured large gain: on the esm table it was 3–16× faster than the browser per step. DuckDB-WASM's threads bundle is still experimental and needs cross-origin isolation (section 3).

**Is Meilisearch a solution?** No, not for this table:

- **It matches different text.** It matches whole words, with prefix and typo tolerance, where the search box matches substrings.
- **It cannot hand its matches back.** The crossfilter needs every matching row, and Meilisearch's search route returns 1,000 hits by default. Its docs warn that raising the limit past 20,000 "may result in queries taking seconds".
- **Its substring operator adds nothing.** That operator is an experimental `CONTAINS` filter, which does the scan DuckDB already does in 0.03–0.3 s.
- **It costs a service.** Every deployment would have to run it, with an index per dataset and its own access control.

On the server engine, search is not the bottleneck anyway: 0.13 s (umap) and 1.13 s (esm). The pick is: 4.69 s on esm.

**Recommendation.** Do the in-engine fixes first, then measure again. They cost no new service and keep every feature:

- compute the search's hit set once;
- start the category summaries' pre-aggregation early, or turn it off for picks;
- disable the summaries that are off screen;
- store Parquet sources as tables when they fit.

If esm-sized tables must answer a pick in about 1 s, open the server-connector issue that ADR 0011 names, and plan it as a sandboxed DuckDB per session. Do not bring Meilisearch back.

## 0. The experiment run for this note

The experiment used Python `duckdb==2.0.1`, native, in an isolated venv under `/tmp/claude-1000/research-summary-table/`, on the benchmark machine (i9-13900H, 20 threads). The table was `refseq-esm.parquet` from the benchmark's cache. It has 2,093,408 rows and 45 columns: 19 `VARCHAR`, 23 numbers and 3 `BOOLEAN`. The table was loaded once as a stored table, with a row column and a search column built as GaaS builds them: `lower(concat_ws(chr(31), <text columns>))` (`packages/ui/app/composables/usePageEngine.ts:40-65`).

The stand-in for one redraw of the summary table is **43 queries**:

- 23 histograms of 20 bins, each `floor((x - lo) / w)` with `GROUP BY` and `count(*)`;
- 19 top-10 category counts;
- one page of 100 rows ordered by the row column.

Booleans were left out. These are not Mosaic's exact SQL, so compare the ratios between rows of the table below, not its absolute times with the browser's. Each figure is a single run, not a median, and results were fetched as Python rows, not Arrow.

| Step (measured here) | 1 thread | 4 threads | 20 threads |
|---|---|---|---|
| 42 summaries filtered by a pick (`phylum = 'Pseudomonadota'`, 1,109,433 rows) | 1.35 s | 0.50 s | 0.50 s |
| Building Mosaic-style pre-aggregates for that pick: 44 `CREATE TABLE … GROUP BY phylum, <bin or value>` | 2.96 s | 1.00 s | 1.01 s |
| 43 summaries filtered by `contains(search, 'restriction')` (31 rows) | 8.06 s | 2.37 s | 1.71 s |
| The same search as one `CREATE TEMP TABLE hits AS SELECT row …` | 0.20 s | — | 0.034 s |
| The 43 summaries filtered by `row IN (SELECT row FROM hits)`, 31 hits | 0.09 s | — | 0.09 s |
| `contains(search, 'pseudomonas')` (108,222 rows): 43 summaries, `contains` each time | 11.75 s | — | 1.81 s |
| The same, after the hit set is built once (0.29 s / 0.03 s): the 43 semi-join queries alone, so 0.87 s in total on 1 thread | 0.58 s | — | 0.44 s |
| DuckDB `fts` index over the 19 text columns (`PRAGMA create_fts_index`) | 45.0 s | — | 7.1 s |
| One `match_bm25` query over that index | 0.105 s | — | — |

The JSON array of the 108,222 matching row ids is 911,300 bytes (0.9 MB). The ids of all 2,093,408 rows come to 17,729,562 bytes (17.7 MB).

## 1. Meilisearch for the search

### 1.1 What Meilisearch matches

- **Word prefixes, not substrings.** "Prefix search only applies to the **last word** in a multi-word query", and it matches "based on the beginning of the last word" ([configure prefix search](https://www.meilisearch.com/docs/capabilities/full_text_search/how_to/configure_prefix_search.md)). Infix matching inside a word is not documented for full-text search. The one documented substring route is a filter (below).
- **Typos by default.** "Meilisearch accepts one typo for query terms containing five or more characters, and up to two typos if the term is at least nine characters long." Typo tolerance can be disabled ([typo tolerance settings](https://www.meilisearch.com/docs/capabilities/full_text_search/relevancy/typo_tolerance_settings.md)).
- **Ten query terms.** "The maximum number of terms taken into account for each search query is 10." Each attribute has "a maximum of 65535 positions"; extra words "will be silently ignored" ([known limitations](https://www.meilisearch.com/docs/resources/help/known_limitations.md)).
- **A substring filter, experimental.** "`CONTAINS` filters results containing partial matches to the specified string pattern, similar to a SQL `LIKE`." It is experimental, enabled with `containsFilter` ([filter expression syntax](https://www.meilisearch.com/docs/capabilities/filtering_sorting_faceting/advanced/filter_expression_syntax.md)). It works on filterable attributes, and each filterable value is limited to 468 bytes (known limitations). No version or performance note was found for it (**unverified**).

**What the difference means on GaaS's data.** Today's search is a literal, case-insensitive substring match (`usePageEngine.ts:60-65`). On the esm table a word-based engine returns different rows. DuckDB's `fts` index (word tokens, Porter stemmer) stands in for one here (measured here):

| Query | Substring (today) | Word index (DuckDB `fts`) | Why |
|---|---|---|---|
| `restriction` | 31 rows | 0 | The value is `RestrictionSfiI`, one token. |
| `pseudo` | 1,135,312 | 786 | Substring finds `Pseudomonadota`, `Pseudo-CoCoNut`, `pseudotuberculosis`… |
| `pseudomonas` | 108,222 | 106,545 | Substring also finds the word inside longer words. |
| `pseudomonadota` | 1,109,433 | 1,109,433 | A whole word: both agree. |

Meilisearch's prefix search would match `restriction` as the start of `RestrictionSfiI`, if its tokenizer keeps that string as one word (**unverified**). It would still miss a fragment inside a word, such as `SfiI`. The Pfam, HMMER and system names in these tables are identifiers glued together with `_`, `-`, `,` and camel case. For them substring matching is the useful meaning, which is an inference from the values above.

### 1.2 Feeding Meilisearch's matches back into the crossfilter

For Meilisearch to serve only the search, its matches must reach DuckDB as a row-id set, so that every summary can be filtered by it. That step is where it breaks:

- **The search route is capped.** "By default, Meilisearch returns up to 1000 documents per search." Raising `maxTotalHits` "will negatively impact search performance", and "values over `20000` may result in queries taking seconds to complete" ([paginate search results](https://www.meilisearch.com/docs/capabilities/full_text_search/how_to/paginate_search_results.md); known limitations). A common term here matches more than a million rows (`pseudo`, above).
- **The documents route is the only uncapped one, and it does not search.** `POST /indexes/{uid}/documents/fetch` takes `filter`, `fields`, `limit` and `offset`, and no maximum `limit` is documented ([list documents with POST](https://www.meilisearch.com/docs/reference/api/documents/list-documents-with-post.md)). So a full id list would mean the experimental `CONTAINS` filter on the documents route: DuckDB's own substring scan, run in another service.
- **The transfer is large.** The ids of every row are 17.7 MB as JSON, and the 108,222 hits of `pseudomonas` are 0.9 MB (measured here). They must be loaded into DuckDB-WASM before any summary can use them.
- **The semi-join itself is cheap.** 43 summaries filtered by a 108,222-row hit table took 0.44–0.58 s natively (section 0). Feeding a row-id set back works, whichever engine produced it. What does not pay is producing that set in Meilisearch.

### 1.3 What a Meilisearch index costs

- **Indexing.** "Adding new documents to an index is a multi-threaded and memory-intensive operation." By default it uses half the threads and two-thirds of the RAM (`--max-indexing-threads`, `--max-indexing-memory`) ([RAM and multithreading](https://www.meilisearch.com/docs/resources/self_hosting/performance/ram_multithreading.md); [configuration reference](https://www.meilisearch.com/docs/resources/self_hosting/configuration/reference.md)). The docs state no time for 2 million documents × 45 attributes, and none was measured here (**unverified**). For scale, DuckDB's own word index over the same 19 text columns took 7.1 s on 20 threads (measured here).
- **Lifecycle.** An index per dataset must be created when a table is first opened, kept until its analysis is deleted, and rebuilt if its file changes. GaaS already does this work for Storage objects (the #264–#269 storage-leak work), and an index would double it.
- **Access control.** Tenant tokens are JWTs whose `searchRules` hold a `filter` that "Meilisearch applies … to all searches made with that tenant token" ([tenant token payload](https://www.meilisearch.com/docs/capabilities/security/advanced/tenant_token_payload.md)). The pages describe search only. Whether search rules also restrict the documents route, which section 1.2 needs, is **unverified**. Without that, every call would have to go through a GaaS endpoint that checks the owner.
- **Operations.** It is one more stateful service in every deployment, intranet ones included. The Community edition is MIT; some features need the BUSL Enterprise edition ([enterprise edition](https://www.meilisearch.com/docs/resources/self_hosting/enterprise_edition.md)). The latest release is v1.60.0, of 2026-12-07 ([releases](https://github.com/meilisearch/meilisearch/releases)).
- **ADR 0011 already weighed it.** ADR 0011 rejected Meilisearch facets for the crossfilter (no histogram, one facet search per column per change, pulling every hit for a plot) and removed Meilisearch from GaaS. Using it for search alone avoids the facet objections but keeps the service, and section 1.2 shows the match set still cannot come back.

### 1.4 In-engine alternatives to the substring scan

- **DuckDB full-text search (`fts`).** It offers BM25 with a Porter stemmer, English stopwords, and a default `ignore` regex that drops every non-letter. "By default, the FTS index will not update automatically when the input table changes" ([full-text search, 2.0 docs](https://duckdb.org/docs/2.0/core_extensions/full_text_search)). It is word-based, so it changes the meaning of the search exactly as Meilisearch would (table in 1.1). It cost 7–45 s to build on esm (section 0). DuckDB-WASM's v1.29.0 release notes list `fts` among its supported extensions ([v1.29.0](https://github.com/duckdb/duckdb-wasm/releases/tag/v1.29.0)). The 2.0 WASM-extensions page answered 404, so its status in 1.33 is **unverified**. Not a fit.
- **N-gram or trigram index in DuckDB.** DuckDB's only index is ART, "mainly used to ensure primary key constraints and to speed up point and very highly selective (i.e., < 0.1%) queries". A min-max zonemap is created for every column ([indexes, 2.0 docs](https://duckdb.org/docs/2.0/sql/indexes)). Nothing in DuckDB accelerates `LIKE '%x%'`. A hand-built trigram table (row id, trigram) could narrow candidates with a join. That is untested here, and the 0.03–0.3 s scan leaves little to win (an estimate).
- **Postgres `pg_trgm`.** Its GIN/GiST indexes "support trigram-based index searches for `LIKE`, `ILIKE`, `~`, `~*` and `=` queries" ([pg_trgm](https://www.postgresql.org/docs/current/pgtrgm.html)). The local Supabase image (`public.ecr.aws/supabase/postgres:15.8.1.021`) offers `pg_trgm` 1.6 and `pgroonga` 3.0.7 in `pg_available_extensions` (measured here). PGroonga rewrites `column LIKE '%KEYWORD%'` to its own operator on `text` columns, but on `varchar` "`LIKE` or `ILIKE` are always sequential search" ([PGroonga LIKE](https://pgroonga.github.io/reference/operators/like.html)). Either one means loading every result table into Postgres rows, and the summaries would still run in DuckDB. Not a fit.

### 1.5 Is search still the bottleneck?

It is on one engine only. In the benchmark, search took 0.13 s (umap) and 1.13 s (esm) on the server engine, and 0.40 s for umap stored in the browser. In the browser on esm it took 17.99 s stored, and as a view over Parquet it froze for more than 180 s. There it is the worst step.

**Why it is slow.** The search box's clause is a Mosaic match clause (`packages/ui/app/components/summary-table/SummaryTableView.client.vue:86-91`), whose metadata type is `'match'` (`mosaic-core@0.35.1:src/clause/MatchClause.ts:73`). Mosaic pre-aggregates only `'point'`, `'interval'` and `'composite'` clauses (`mosaic-core@0.35.1:src/preagg/PreAggregator.ts:314-323`). So every search change re-runs every summary with the `contains()` predicate. Each query rescans the whole search column. Over a Parquet view, it also recomputes the column from the file, because the view defines it (`usePageEngine.ts:264-274`). Mosaic consolidates only queries with no `WHERE`, `ORDER BY` or `DISTINCT` (`mosaic-core@0.35.1:src/QueryConsolidator.ts:133-140`), so filtered summaries are never merged.

**The fix, inside the engine.** Scan once per search text into a hit table, then filter by it. Natively and single-threaded this took 8.06 s → 0.29 s for 31 hits, and 11.75 s → 0.87 s for 108,222 hits (section 0, measured here). The search would then be a clause whose predicate is a semi-join on the row column (`__gaas_row`), with the substring meaning unchanged.

- **The cache.** Mosaic caches results by SQL text (`mosaic-core@0.35.1:src/QueryManager.ts:105-113`), so each search text needs its own hit-table name, for example a hash of the text. Otherwise a cached answer would outlive its hits.
- **The view case.** For a Parquet view, the scan reads the file once instead of 43 times.
- **The browser estimate.** If DuckDB-WASM runs these queries 2–3× slower than native single-threaded, esm search in the browser would take about 0.5–2 s instead of 18 s (an **estimate**; the ratio comes from comparing section 0 with the brief's stored-table rows).

## 2. Making the crossfilter faster

### 2.1 What Mosaic's pre-aggregation covers, and why a pick is slow

Mosaic "automatically builds optimized data cube indexes to support interactive linked views" ([Mosaic paper, IEEE TVCG 2024 / VIS 2023](https://idl.uw.edu/papers/mosaic)). In 0.35.1, the PreAggregator keeps one table per filtered client of the active clause. Each table is grouped by the client's own dimensions plus the active clause's value: the bin for an interval, the value for a point (`mosaic-core@0.35.1:src/preagg/PreAggregator.ts:49-63, 297-350`). It covers **point clauses (category picks) and interval clauses (brushes)**, but not match clauses (search).

The builds start in two places:

- **On activation.** `activateSelection` calls `preaggregator.request` for every client of the selection (`mosaic-core@0.35.1:src/Coordinator.ts:346-357`). The Mosaic docs describe activation as "a brush interactor may trigger an activation event when the cursor enters a brushable region" ([Mosaic core](https://idl.uw.edu/mosaic/core/)).
- **Otherwise, on the first update.** `updateSelection` requests the same build from inside the update (`Coordinator.ts:367-400`).

Each build is `mc.exec(createQuery)` (`PreAggregator.ts:272`). An `exec` sets `pendingExec`, and `next()` sends nothing else while it is set (`mosaic-core@0.35.1:src/QueryManager.ts:57, 67`). So the builds run **one at a time and block every other query**.

**In GaaS, only histograms activate.** `columnHistogram.ts:446-449` calls `selection.activate` on hover (`SummaryTableHistogram.vue:270`). The category summary builds a point clause (`columnCategories.ts:262`) but never activates one. The consequences:

- **A brush** pays for its builds while the pointer hovers: the benchmark's "hover before a brush", 10.23 s on the esm view. The brush itself then redraws from small tables: 0.78 s.
- **A pick** pays for up to about 44 serial builds (one per histogram and category summary; both are `GROUP BY` + `count()` queries Mosaic can pre-aggregate, `columnHistogram.ts:205-208`, `columnCategories.ts:209-218`) at the moment of the click, and then for the queries. That fits the measured 19.91 s (view) and 13.93 s (stored) for the browser, and 4.69 s for the server. That this is the cause is an inference from the code. A Mosaic debug log would confirm it, because QueryManager logs each request's time (`QueryManager.ts:146`).
- **The builds are not small.** Building the 44 pre-aggregates for a `phylum` pick took 2.96 s single-threaded and 1.0 s on 4 or more threads natively, against 1.35 s for simply running the 42 filtered queries (measured here). For one pick on a wide table, pre-aggregation costs more than it saves. It pays off when the user then picks again in the same column, because the tables are kept.

**Remedies, cheapest first.** These are inferences, not yet measured:

1. **Activate on hover in the category summary as well**, as the histogram does. The pick's cost moves to the hover, as it does for brushes.
2. **Turn off pre-aggregation for point clauses on wide tables.** Today `preaggregator.request` is wrapped (`usePageEngine.ts:208-216`), so a rule could live there. Or set `coordinator.preaggregator.enabled = false` while a pick is active.
3. **Take Mosaic's reworked pre-aggregation when it is released.** On `main`, commit `16de96b` (#1288, 2026-12-08) adds a `preagg` connector command. Commit `707036b` (#1421, 2026-12-09) makes it "the only pre-aggregation path". The new `PreAggregateRegistry` sends its requests "straight to the connector rather than through QueryManager so they never enter the SQL result cache, consolidation, or exec ordering" (`mosaic@e5ad604:packages/mosaic/core/src/preagg/PreAggregateRegistry.ts`). This removes the serial `exec` blocking. It is a breaking change: it removes `preagg.schema` and `preaggregator.dropSchema()`, so GaaS's wrapper would change. Commit `3e3e159` (#1453) reports "30% speed ups" for brushing with interleaved queries, at 20 ms latency.

### 2.2 Consolidation and caching

- **Consolidation.** It merges queries that differ only in their `SELECT` list. Any query with a `WHERE`, `QUALIFY`, `HAVING`, `ORDER BY` or `DISTINCT` keeps its own key (`QueryConsolidator.ts:133-140`). Filtered summaries all have a `WHERE` that leaves out their own clause, so they never merge. A pick costs about 47 round trips by construction.
- **Caching.** Results are cached in an LRU keyed by SQL text, capped at 256 MB by default (`mosaic-core@0.35.1:src/util/cache.ts:23`). Returning to an earlier filter state is answered from memory. GaaS clears the cache when it reloads a table (`usePageEngine.ts:250-252`).

### 2.3 Connectors, batching and HTTP

- **The connectors.** 0.35.1 ships three: `wasmConnector`, `restConnector` and `NodeConnector` (`mosaic-core@0.35.1:src/connectors/`). There is no socket connector in this version, and no connector batches several queries into one request. Each `restConnector.query` is one `fetch` (`connectors/rest.ts`). `main` adds a `ClickHouseConnector` (`a681b82`, #1163; `mosaic@e5ad604:packages/mosaic/core/src/connectors/clickhouse.ts`).
- **The query limit.** QueryManager allows up to 32 requests in flight (`QueryManager.ts:39`).
- **The browser's limit.** Over HTTP/1.1, Chromium opens at most 6 connections per host: "Default to allow up to 6 connections per host" ([`net/socket/client_socket_pool_manager.cc`](https://github.com/chromium/chromium/blob/main/net/socket/client_socket_pool_manager.cc)). HTTP/2 multiplexes streams on one connection, and recommends allowing at least 100 concurrent streams ([RFC 9113 §5, §6.5.2](https://www.rfc-editor.org/rfc/rfc9113)). The spike server was Python's `ThreadingHTTPServer` with `protocol_version = "HTTP/1.1"` (`b5e71059bd:scripts/benchmark-summary-table/spike-server.py`), so the benchmark's server column ran at most 6 queries at once.
- **Mosaic's servers.** "Node, Rust, and Go support HTTP/2 and HTTP/1.1 over HTTPS. Python's current server does not" (`mosaic@e5ad604:packages/server/README.md`). With 47 queries of a few milliseconds each, HTTP/2 could cut queueing. That is an estimate, not measured.

### 2.4 Precomputed tiles (Falcon, imMens)

- **imMens.** It precomputes "multivariate data tiles" by binned aggregation and "sustains 50 frames-per-second brushing & linking among dozens of visualizations" ([imMens, EuroVis 2013](https://idl.uw.edu/papers/immens)).
- **Falcon.** It "reindexes data upon changes to the active view a user is brushing in", with "constant brushing performance regardless of data size" ([Falcon, CHI 2019](https://idl.uw.edu/papers/falcon)).
- **What they share with Mosaic.** Both build on a precomputed or per-active-view index, which is the idea Mosaic's pre-aggregation already implements per client. Both were designed for binned numeric dimensions. Neither helps a free-text filter, whose possible values cannot be enumerated in advance. Adopting either would replace Mosaic's clients rather than speed them up. Not a fit beyond what 2.1 already gives.

### 2.5 Sampling and progressive summaries

Mosaic 0.35.1 can approximate distinct counts and quantiles with the DuckDB `datasketches` extension (`useSketches`, `PreAggregator.ts:24-32`). It has no sampling mode. A progressive scheme would be GaaS's own code, and would trade exact counts for speed. One example: draw summaries from a `TABLESAMPLE` first, then replace them with exact ones. The summary table shows exact counts on hover today, so this changes a feature. Not recommended before the fixes in 1.5 and 2.1.

### 2.6 Fewer queries: only the summaries on screen

"Disabling a client can improve system performance when associated interface elements are offscreen". A disabled client neither initializes nor answers until it is enabled again (`mosaic-core@0.35.1:src/MosaicClient.ts:24-27, 186-211`). `updateSelection` registers a deferred request for a disabled client (`Coordinator.ts:375-379`). On a 45-column table only a fraction of the headers is visible at once, so an `IntersectionObserver` that toggles `client.enabled` would cut a pick's query count to roughly the visible headers plus the rows. The saving per pick is roughly in proportion to the hidden headers (an estimate). Its cost is a short wait when the user scrolls sideways.

## 3. DuckDB-WASM's threads bundle

- **What 1.33 ships.** `1.33.1-dev114.0` ships two browser bundles: `duckdb-base.wasm` (33.8 MB) and `duckdb-threads.wasm` (33.8 MB), each with its workers (`duckdb-wasm@1.33.1-dev114.0:dist/`). The older `mvp`, `eh` and `coi` names are gone. "base: single-threaded, requires WebAssembly exception handling. threads: multi-threaded, additionally requires SIMD, threads and cross origin isolation" (`dist/types/src/platform.d.ts:4-7`). `selectBundle` picks `threads` only when `crossOriginIsolated` is true (`dist/duckdb-browser.mjs`). GaaS loads the base bundle on purpose, because it "needs no cross-origin isolation" (`usePageEngine.ts:862-872`).
- **Its status.** "DuckDB-Wasm default mode is single threaded. Multithreading is at the moment still experimental" ([duckdb-wasm README](https://github.com/duckdb/duckdb-wasm)). The v1.33.0 release says "There are no real differences from 1.32.0" ([releases](https://github.com/duckdb/duckdb-wasm/releases)). No speed-up figure is published (**unverified**).
- **What isolation requires.** A document is cross-origin isolated only when served with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` or `credentialless` ([MDN crossOriginIsolated](https://developer.mozilla.org/en-US/docs/Web/API/Window/crossOriginIsolated)).
- **What isolation breaks.**
  - Every cross-origin resource must opt in with CORP or CORS, and "the entire chain of the documents, including parent frames and child frames, must be cross-origin isolated, too" ([web.dev COOP/COEP](https://web.dev/articles/coop-coep); [why COOP/COEP](https://web.dev/articles/why-coop-coep)).
  - COOP leaves a popup's `window.opener` `null`.
  - `credentialless` was "available from Chrome 96 and in Edge, but is not yet supported by other browsers" (web.dev, last updated June 2022; current Safari support **unverified**).
  - For GaaS this touches third-party embeds, any popup-based sign-in, and Storage signed URLs on another origin. DuckDB's own range reads use CORS, so they should pass. That is an inference: the headers could be limited to summary-table routes with Nitro route rules, which was not tested.
- **The expected speed-up.** Natively, 1 → 4 threads sped the pick queries 2.7×, the pre-aggregate builds 3.0× and the per-summary search 3.4×. Going on to 20 threads added little (section 0, measured here). Whether WebAssembly threads scale like native ones is **unverified**. Treat about 2–3× on a typical laptop as an upper estimate. That is smaller than the gains from 1.5 and 2.1, and those need no new headers.

## 4. Other engines and stacks

- **Mosaic over a server DuckDB** (ADR 0011's "kept for later"):
  - *The gain.* The benchmark measured 3–16× per step on esm. Mosaic ships Python, Rust, Node and Go DuckDB servers. Since `main`, they serve the new `preagg` command, except Go (`mosaic@e5ad604:packages/server/README.md`; commit `707036b`). The clients do not change, which is what ADR 0011 relied on.
  - *The cost: client SQL.* DuckDB's own advice: "Do not execute SQL from untrusted sources without proper sandboxing". `enable_external_access = false`, `lock_configuration`, `allowed_paths`, `memory_limit` and `threads` narrow what a query can do, but "are not a substitute for proper sandboxing" ([Securing DuckDB](https://duckdb.org/docs/2.0/operations_manual/securing_duckdb/overview)).
  - *The cost: namespaces.* The spike's shared database collided on table names, so it needs a schema or database per session (benchmark observation).
  - *The cost: access.* Per-owner access must be checked when the server opens a signed URL.
  - *Fit.* Best measured speed. Ops cost: one more process, which can run on the single node.
- **ClickHouse or chDB.** chDB is "an in-process OLAP SQL Engine … powered by ClickHouse", with Python, Go, Rust, Node.js and other bindings and a WebAssembly build ([chDB README](https://github.com/chdb-io/chdb); [ClickHouse docs: chDB](https://clickhouse.com/docs/chdb)). Mosaic's ClickHouse connector exists only on `main` and "does not support `preagg` yet" (commit `707036b`). GaaS's SQL is DuckDB dialect (`contains`, `read_parquet`, `file_row_number`), so it would need porting. Not a fit now.
- **Apache DataFusion.** A "multi-threaded, vectorized execution engine" in Rust ([datafusion.apache.org](https://datafusion.apache.org/)). No official browser build was found, and Mosaic has no connector for it. Not a fit.
- **Polars.** "Available for Python, R and NodeJS" ([docs.pola.rs](https://docs.pola.rs/)). No official browser support was found, and it has no SQL connector to Mosaic. Not a fit.
- **FINOS Perspective** ([github.com/finos/perspective](https://github.com/finos/perspective), now perspective-dev, v5.12.0, 2026-12-07, Apache-2.0):
  - *What it is.* "An open-source data grid, pivot table and charting component for large, real-time and streaming datasets". Its engine is compiled to WebAssembly, runs in a worker or remotely, and in 5.x offers "virtual servers that run Perspective's UI directly on external engines like DuckDB, ClickHouse, PostgreSQL and Polars".
  - *The gaps.* v5.10.0 added a "Summary plugin", whose content was not checked. Per-header histograms and crossfiltering between viewers are **unverified**.
  - *Fit.* It would replace GaaS's summary table and the Mosaic sibling plots rather than speed them up. Not a fit unless a rewrite is on the table.
- **Postgres extensions.**
  - `pg_duckdb` could not be read (the README fetch returned no text; **unverified**).
  - `pg_mooncake` is now "a Postgres extension that creates a columnstore mirror of your Postgres tables in Iceberg" ([README](https://github.com/Mooncake-Labs/pg_mooncake)).
  - ParadeDB `pg_search` has BM25, an `ngram` tokenizer for "partial matching", and aggregate pushdown, under AGPL-3.0 ([docs](https://www.paradedb.com/docs/reference/tokenizers/overview); [repo](https://github.com/paradedb/paradedb)).
  - Hydra `columnar` shows no archive notice, but its README licence statements disagree (**unverified** status).
  - None is in the local Supabase image, which has `pg_trgm` and `pgroonga` (measured here). The `supabase/postgres` extension pin file lists none of `pg_duckdb`, `pg_mooncake` or `pg_search` ([versions.json](https://github.com/supabase/postgres/blob/develop/nix/ext/versions.json)).
  - All of them need result files loaded into Postgres, and Mosaic has no Postgres connector. Not a fit.
- **In-memory JavaScript (crossfilter, Arquero).** Crossfilter is fast "even with datasets containing a million or more records". Dimensions past 8, 16 and 32 add "additional overhead", and the project is "seeking new maintainers" ([crossfilter README](https://github.com/crossfilter/crossfilter); [API reference](https://github.com/crossfilter/crossfilter/wiki/API-Reference)). Arquero handles "million+ rows" ([arquero README](https://github.com/uwdata/arquero)). Both need every row downloaded and decoded into JavaScript, which ADR 0011 rejected for the general case. A 45-column esm table would need 45 crossfilter dimensions. For small CSV tables they could skip DuckDB's boot entirely, but at the cost of a second engine. Not recommended.

## 5. The page-side second per pick

On the server, umap's filtered queries took a few milliseconds each, yet a pick took 1.17 s. Where the rest goes, judged from the code:

- **Serial pre-aggregate builds and their round trips.** The first pick on a column runs about 11 `CREATE TABLE` `exec`s one after another, each blocking the queue (section 2.1), before the update queries go out. With HTTP/1.1 and 6 connections, the ~12 update queries then queue as well. This is likely a large share of the second (an inference).
- **Arrow decoding.** Mosaic decodes each result with flechette (`mosaic-core@0.35.1:src/util/decode-ipc.ts`). flechette reports "2-7x faster array extraction" than Arrow JS, and warns it "may have a slightly slower initial parse" ([flechette README](https://github.com/uwdata/flechette)). GaaS's summaries call `toArray()` on each result (`columnHistogram.ts:112`, `columnCategories.ts:223`), which builds a row object per bin. With 20–100 rows per summary this is small (an inference).
- **Vue and SVG.** Each histogram and category bar is a Vue `v-for` over `<rect>` elements (`SummaryTableHistogram.vue:339-365`, `SummaryTableCategories.vue:298-357`). Each summary's result arrives separately, so the page re-renders up to 47 times per pick. A Chrome performance trace of one pick would settle how much of the second is scripting, layout and paint (not done here).
- **Known remedies.**
  - Measure first with the Mosaic logger's per-request times (`QueryManager.ts:146`) and a performance trace.
  - Apply 2.1 (no serial builds at pick time) and 2.6 (fewer clients).
  - Batch the result-to-state writes in one animation frame: Mosaic already waits a frame to gather queries for consolidation (`QueryConsolidator.ts:63-71`), but results land one by one.
  - Draw each summary as one `<path>` or one canvas instead of many `<rect>` nodes, if the trace shows rendering dominates.

## 6. Comparison

| Option | Speed potential | Keeps all features? | Ops cost | Security / access control | Effort |
|---|---|---|---|---|---|
| Hit set once for search (1.5) | esm search ~8 s → ~0.3 s natively; browser 18 s → ~0.5–2 s (estimate) | Yes, substring meaning kept | None | None new | Small: GaaS's search clause and a temp table per search text |
| Activate category pre-aggregation on hover, or skip it for picks (2.1) | Pick cost moves to hover, or drops to the plain queries (natively 4.3 s → 1.35 s single-thread for esm) | Yes | None | None | Small |
| Only on-screen summaries (2.6) | Pick and search queries ∝ visible headers | Yes (short wait on sideways scroll) | None | None | Small to medium |
| Mosaic `main` pre-aggregation (2.1) | Removes serial `exec` blocking; +30% brushing reported | Yes | None | None | Medium: breaking upgrade when released |
| DuckDB-WASM threads (3) | ≤ ~2–3× (estimate from native scaling) | Yes | COOP/COEP headers | Isolation may break embeds and popups | Medium, experimental |
| Server DuckDB connector (4) | Measured 3–16× on esm per step; more with HTTP/2 | Yes | One server process; per-session namespaces | Runs client SQL: needs a sandbox and per-owner checks on signed URLs | Medium to large |
| Meilisearch for search (1) | Search only, and capped at 1,000–20,000 hits | **No**: word, prefix and typo matching instead of substrings; cannot return millions of matches | One more stateful service and an index per dataset | Tenant tokens cover search; the documents route is unverified | Large |
| DuckDB `fts` (1.4) | Fast queries (0.1 s), slow build (7–45 s) | **No**: word and stemmed matching | None | None | Medium |
| Postgres `pg_trgm` / `pgroonga` (1.4) | Indexed substring search | Partly: search only, summaries still elsewhere | Result tables copied into Postgres | RLS available | Large |
| Perspective (4) | Unmeasured | Unverified (header summaries, linked views) | None (WASM) or a server | Depends on mode | Rewrite |
| crossfilter / Arquero (4) | Fast for small tables | Mostly, small tables only | None | None | Rewrite, second engine |

## 7. Open questions and what to measure next

1. **Re-run the benchmark** with the hit-set search (1.5) and category activation or disabled point pre-aggregation (2.1), in the browser engine. Do the esm search and pick drop as the native numbers suggest?
2. **Log per-request times** with Mosaic's logger (`QueryManager.ts:146`) and record one Chrome trace for a umap pick on the server engine. That splits the 1.17 s into queue, query, decode and render.
3. **Count queries per pick and search** with `client.enabled` tied to visibility (2.6).
4. **Try the threads bundle** behind COOP/COEP on the summary-table test page, if the maintainer wants the number. Check which GaaS pages embed cross-origin content or use popups first.
5. **Re-run the server column** with Mosaic's Rust or Node server over HTTPS (HTTP/2) instead of the spike's HTTP/1.1 server, with `enable_external_access = false` after load and one schema per page.
6. **Track the release** that carries Mosaic `#1288`/`#1421`, and weigh the upgrade against GaaS's `preaggregator.request` wrapper.
7. **Decide whether word-based search should be an option.** For long free-text columns a ranked word search could be worth adding beside the substring box. No current GaaS table has such columns (from the two tables read here).

## 8. What could not be verified

- How long Meilisearch takes to index 2 million rows × 45 attributes, and whether tenant-token search rules apply to the documents route.
- How Meilisearch tokenizes camel-case identifiers such as `RestrictionSfiI`.
- Whether DuckDB-WASM 1.33 can load `fts`: the 2.0 WASM-extensions page answered 404.
- The speed-up of DuckDB-WASM's threads bundle, and Safari's current support for COEP `credentialless`.
- What Perspective's Summary plugin shows, and whether Perspective viewers crossfilter each other.
- `pg_duckdb`'s README, and Hydra `columnar`'s status.
- How the page-side second divides between queueing, decoding and rendering: no trace was taken.
- That the serial pre-aggregate builds account for most of the pick time: the code shows they run, but no per-request log was taken.

## 9. Sources

- GaaS at `a5e1a4d34b`: `packages/ui/app/composables/usePageEngine.ts`, `packages/ui/app/composables/summaryTable/columnHistogram.ts`, `columnCategories.ts`, `packages/ui/app/components/summary-table/*.vue`, `scripts/benchmark-summary-table/browser.mts`. Spike `b5e71059bd`: `scripts/benchmark-summary-table/spike-server.py`.
- ADRs: `docs/adr/0011-summary-tables-query-in-the-browser-with-mosaic.md`, `docs/adr/0001-usage-statistics-server-filtered-observable-plot.md`.
- Mosaic 0.35.1 (installed): `src/Coordinator.ts`, `QueryManager.ts`, `QueryConsolidator.ts`, `MosaicClient.ts`, `preagg/PreAggregator.ts`, `clause/MatchClause.ts`, `connectors/*.ts`, `util/cache.ts`. Mosaic `main` at `e5ad604`: commits `16de96b`, `707036b`, `3e3e159`, `a778e98`, `a681b82`; `packages/server/README.md`, `packages/server/duckdb-server/README.md`, `packages/server/duckdb-server-rust/Readme.md`, `packages/mosaic/core/src/preagg/PreAggregateRegistry.ts`.
- DuckDB-WASM 1.33.1-dev114.0 (installed): `dist/`, `dist/types/src/platform.d.ts`, `README.md`; [releases](https://github.com/duckdb/duckdb-wasm/releases).
- DuckDB 2.0 docs: [full-text search](https://duckdb.org/docs/2.0/core_extensions/full_text_search), [indexes](https://duckdb.org/docs/2.0/sql/indexes), [pattern matching](https://duckdb.org/docs/2.0/sql/functions/pattern_matching), [securing DuckDB](https://duckdb.org/docs/2.0/operations_manual/securing_duckdb/overview); DuckDB v2.0.1 ([releases](https://github.com/duckdb/duckdb/releases)).
- Meilisearch docs: [prefix search](https://www.meilisearch.com/docs/capabilities/full_text_search/how_to/configure_prefix_search.md), [typo tolerance](https://www.meilisearch.com/docs/capabilities/full_text_search/relevancy/typo_tolerance_settings.md), [filter syntax](https://www.meilisearch.com/docs/capabilities/filtering_sorting_faceting/advanced/filter_expression_syntax.md), [pagination](https://www.meilisearch.com/docs/capabilities/full_text_search/how_to/paginate_search_results.md), [known limitations](https://www.meilisearch.com/docs/resources/help/known_limitations.md), [documents fetch](https://www.meilisearch.com/docs/reference/api/documents/list-documents-with-post.md), [facet performance](https://www.meilisearch.com/docs/capabilities/filtering_sorting_faceting/advanced/optimize_facet_performance.md), [RAM and threads](https://www.meilisearch.com/docs/resources/self_hosting/performance/ram_multithreading.md), [tenant tokens](https://www.meilisearch.com/docs/capabilities/security/advanced/tenant_token_payload.md), [editions](https://www.meilisearch.com/docs/resources/self_hosting/enterprise_edition.md), [releases](https://github.com/meilisearch/meilisearch/releases).
- Postgres and Supabase: [pg_trgm](https://www.postgresql.org/docs/current/pgtrgm.html), [PGroonga LIKE](https://pgroonga.github.io/reference/operators/like.html), [supabase/postgres versions.json](https://github.com/supabase/postgres/blob/develop/nix/ext/versions.json), local image `supabase/postgres:15.8.1.021` (`pg_available_extensions`), [pg_mooncake](https://github.com/Mooncake-Labs/pg_mooncake), [ParadeDB](https://www.paradedb.com/docs/reference/tokenizers/overview), [Hydra columnar](https://github.com/hydradatabase/columnar).
- Web platform: [MDN crossOriginIsolated](https://developer.mozilla.org/en-US/docs/Web/API/Window/crossOriginIsolated), [MDN COEP](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Embedder-Policy), [web.dev COOP/COEP](https://web.dev/articles/coop-coep), [web.dev why COOP/COEP](https://web.dev/articles/why-coop-coep), [Chromium client_socket_pool_manager.cc](https://github.com/chromium/chromium/blob/main/net/socket/client_socket_pool_manager.cc), [RFC 9113](https://www.rfc-editor.org/rfc/rfc9113).
- Papers: [Mosaic](https://idl.uw.edu/papers/mosaic), [Falcon](https://idl.uw.edu/papers/falcon), [imMens](https://idl.uw.edu/papers/immens); [Mosaic core docs](https://idl.uw.edu/mosaic/core/).
- Other engines: [flechette](https://github.com/uwdata/flechette), [Perspective](https://github.com/finos/perspective), [chDB](https://github.com/chdb-io/chdb), [ClickHouse chDB docs](https://clickhouse.com/docs/chdb), [DataFusion](https://datafusion.apache.org/), [Polars](https://docs.pola.rs/), [crossfilter](https://github.com/crossfilter/crossfilter), [Arquero](https://github.com/uwdata/arquero).
