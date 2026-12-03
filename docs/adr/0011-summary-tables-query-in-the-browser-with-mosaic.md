---
status: accepted
date: 2026-12-03
---

# Summary tables query their data in the browser, with Mosaic over DuckDB-WASM

A summary table (#233) draws a column summary in every header and crossfilters them, and the pages that hold one draw sibling plots off the same filters (the defensefinder wiki's distribution bars and heatmap). We decided that the summary table and those plots are Mosaic clients sharing one Selection over one DuckDB-WASM instance per page, reading Storage objects through signed URLs, with no query endpoint on the server. This is the case ADR 0001's revisit trigger names — linked brushing across widgets, over data users explore rather than read — and it is result data, not usage statistics, so ADR 0001 stands for usage statistics.

## Considered options

- **Meilisearch facets** (the earlier prototype). Rejected: it gives a number only its minimum and maximum, so it cannot draw a histogram; crossfilter costs one facet search per column on every change; a plot over the whole table means pulling every hit (defensefinder fetches up to 500,000); and every dataset must be indexed by a search service every deployment runs. Meilisearch is removed from GaaS with the prototype.
- **Mosaic over a DuckDB on the server**, a Nitro endpoint as the connector (quak's kernel model). Scales to any size, but Mosaic connectors send SQL text, so the endpoint would run client SQL in an engine that can reach the disk and the network, behind per-owner access control, on a single node with a native dependency. Kept for later, not rejected: the clients never know which connector answers them, so it can be added without touching them. Its investigation is its own issue.
- **Computing summaries in JavaScript over downloaded rows** (data-cell, the defensefinder table today). No engine to boot, but every change recomputes everything over every row, and the sibling plots each need their own aggregation code.

## Consequences

- **What the browser can hold is the limit.** A Parquet source is read in place over HTTP range requests and has no byte ceiling (defensefinder's 142 MB, 2.09-million-row table works this way). A CSV or TSV source — every Galaxy tabular output — is downloaded whole and refused above a byte ceiling, 100 MB unless the developer sets another; the table says why and links the file.
- **First use downloads DuckDB-WASM**, tens of megabytes, which `@gaas/ui` serves itself rather than from a CDN: no third-party request names the viewer, intranet deployments work, and the version follows the lockfile.
- **The engine lives in `@gaas/ui`** (ADR 0009). `nuxt-galaxy`'s part is to store Galaxy's `column_types` and `column_names` for each dataset, which say which columns are numbers.
- **Revisit trigger**: a table users need that is too large for the browser even as Parquet, or a CSV source past the ceiling that cannot be stored as Parquet. Then add the server connector.
