# The summary-header table: Observable's data table cell, its open ports, and quak

Research note, 2026-12-03, for #233. It is read-only groundwork for the grilling the issue asks for, so nothing here is decided.

**The question.** `@gaas/ui` should have one reusable table whose column headers each draw a small plot of their column (a histogram for numbers, value-count bars for categories). Brushing or clicking a plot filters the table, and every other header redraws against the rows that the other filters leave. The maintainer's reference is Observable's data table cell, through the notebook [@tomlarkworthy/data-cell](https://observablehq.com/@tomlarkworthy/data-cell). The glossary (`CONTEXT.md`) has no word for this component yet, so this note calls it **the summary-header table**. The earlier note calls the same component the "explorer table". Choosing its name is one of the open questions.

**What this pass adds.** The earlier note, [`docs/design/explorer-table-research.md`](../design/explorer-table-research.md) (2026-11-06), already covers four things: the two in-repo prototypes, Mosaic 0.26 (Selections, `vg.table`, connectors, DuckDB-WASM weight, SSR, licence, churn), a first look at Observable's hosted cell, `@observablehq/inputs` and Plot, and short notes on Perspective, TanStack Table, AG Grid and Glide. This note does not repeat those. It adds:

1. the named notebook, read cell by cell;
2. Observable's own summary-chart behaviour, from first-party docs, and which part of its code is open;
3. other open implementations of the pattern, with quak first;
4. a mapping from each behaviour of the reference to the prototypes and to the open sources;
5. what GaaS and Galaxy record about the size of the tables GaaS would feed the component, and how that size could be measured (section 6). No size was measured.

**Citation conventions.**

- GaaS code is cited as `path:line` from the repository root, at `f334c4c2dd`.
- Cloned source is cited as `repo@sha7:path:line`. Each repository was read from a shallow clone of its GitHub upstream on 2026-12-03, at the commit below, and nothing was built or installed. The commits:

  | Repository | Commit | Commit date |
  |---|---|---|
  | `manzt/quak` | `41549f9` | 2026-04-16 (tag v0.3.5) |
  | `observablehq/stdlib` | `6f0fab7` | 2026-10-02 |
  | `observablehq/notebook-kit` | `e154af4` | 2026-11-24 (2.12.0) |
  | `observablehq/inputs` | `275b531` | 2026-11-24 (1.0.1) |
  | `observablehq/framework` | `85e843e` | 2026-05-15 |
  | `uwdata/mosaic` | `759471b` | 2026-12-02 (0.35.1) |
  | `buckaroo-data/buckaroo` | `f6fbe55` | 2026-10-21 |
  | `galaxyproject/galaxy` | `fe50ef4` | 2026-10-21 (head of `release_26.1`) |
  | `galaxyproject/galaxy` | `3e511c1` | 2024-09-20 (head of `release_22.05`) |

  Galaxy is the exception: it was read from an existing full clone of its GitHub upstream, at the heads of the two release branches above, and not run.

- Observable notebooks are cited as `notebook@version:line`, a line in the compiled module that `https://api.observablehq.com/@owner/slug.js?v=4` served on 2026-12-03. Their metadata (licence, dates) comes from `https://api.observablehq.com/document/@owner/slug`, fetched the same day.
- Registry facts come from `npm view` and the PyPI and JSR JSON APIs, all queried on 2026-12-03.
- **Unverified** marks a claim that no primary source settled.

## 1. The named notebook: @tomlarkworthy/data-cell

### What it is

The notebook is a reimplementation of the old Observable data table cell, written as open notebook code. Its interface is new. Its row engine is Observable's own code. Its first cell says so: "The old Observable data table cell, rebuilt for Lopecode and new Observable. Its engine is the original: `applyDataTableOperations` from `@observablehq/stdlib` (ISC). notebook-kit no longer ships that engine, so it comes from `@tomlarkworthy/observablehq-stdlib-5-8-8` […]. The interface is new." (`data-cell@68:2-8`).

- **Version read:** `@68`. The document API reports `latest_version` 68, first published 2026-12-02T08:03Z and updated 2026-12-02T23:03Z. The notebook is a day old.
- **Owner:** Tom Larkworthy. The notebook has 2 likes, 0 forks and no importers (`has_importers: false`).
- **Title mismatch:** the API's `title` field reads "Data Editor", while the notebook's heading reads "Data cell (port)".

**Licence: none declared.** The document API returns `"license": null` and `"copyright": ""` for `data-cell`, and the same for both notebooks it imports (`observablehq-stdlib-5-8-8`, `sticky`). Observable notebooks carry a per-notebook licence field, and Observable's own [@observablehq/summary-table](https://observablehq.com/@observablehq/summary-table), for comparison, returns `"license": "isc"`. This one sets none. Under ADR 0007, GaaS does not redistribute work it holds no licence to. The notebook's code can therefore be read as a reference but not copied, unless its author adds a licence. Its engine (`@observablehq/stdlib`) is ISC, and that part can be used directly.

### Libraries and imports

The notebook imports two notebooks (`data-cell@68:946-947`):

- **`@tomlarkworthy/observablehq-stdlib-5-8-8`.** This is the npm release of `@observablehq/stdlib@5.8.8`, bundled into one ESM file with `bun build`, about 47.6 kB (17.4 kB gzipped). It is stored as a gzipped file attachment and imported through a blob URL. It exports `applyDataTableOperations`, `getSchema`, `inferSchema`, `getTypeValidator` and `makeQueryTemplate` (`observablehq-stdlib-5-8-8@12`, cells `_1`, `_stdlib`, `_test_exports_data_table_engine`).
- **`@tomlarkworthy/sticky`.** This writes the view's state back into the cell's source, so that saving the notebook keeps the filters (`data-cell@68:2-8`). It is a notebook-authoring convenience and plays no part in the table's behaviour.

Charts are drawn with Observable Plot (`Plot.rect`, `data-cell@68:709-713`) for histograms, and with plain flex `<div>` segments for categories (`data-cell@68:730-741`). The table is a plain DOM `<table>` built with `document.createElement` (`data-cell@68:115-516`). Nothing else is imported.

The usage snippet in the notebook imports from `@tomlarkworthy/stdlib-table` (`data-cell@68:28-29`). That notebook does not exist: the document API answers 404 for it (2026-12-03), so the snippet's import path does not resolve.

### How it computes the header summaries

`runState` (`data-cell@68:640-659`) applies the state through stdlib's `applyDataTableOperations`. The state holds filter, sort, slice, column selection, type overrides and derived columns. `runState` then applies the free-text search itself, as a case-insensitive substring match over every shown column. It returns `all`, the rows after search and filters.

`summarize(rows, column, type)` (`data-cell@68:661-695`) makes one pass over `all` for each column:

- **Missing and invalid values.** A value is *missing* if it is `null`, `undefined`, `""` or `NaN`. Otherwise it is *invalid* if stdlib's `getTypeValidator(type)` rejects it. Both are counted, and `distinct` is the number of distinct valid values.
- **Numbers and dates** (`number`, `integer`, `bigint`, `date`): `k = hi === lo ? 1 : Math.min(10, distinct)` equal-width bins over `[min, max]` of the valid values, so at most 10 (`:679`). A date is binned on its epoch milliseconds. The last bin is closed on the right.
- **Everything else:** value counts keyed by `String(v)`, sorted by count. The top **5** are kept, and the rest are summed into `rest` (`:693`).

`summaryChart` (`data-cell@68:697-765`) draws those summaries:

- **Histogram:** a 150 × 28 px `Plot.rect` with no axes (`:709-713`), plus a caption showing `min – max` and the count of valid rows. Missing values are counted but get **no bar**.
- **Categories:** one horizontal stacked bar, made of the top 5 segments, then an `other` segment if `rest > 0`, then an `<empty>` segment if anything is missing (`:731-733`).
- **Mostly unique columns:** if more than 10 values are distinct *and* every valid value is distinct, the chart is replaced by the text "N unique values" (`:727-729`).
- **Hover:** each bin or segment updates a stat line, `"<n> rows (<pct>%)"` of the column's current row count, with the bin range or category label under it (`:750-761`).
- **Row-to-chart highlight:** hovering a table row highlights, in every header, the bin or segment that holds that row's value (`wrap.highlight`, `:762`, wired at `:487-492`).

### How it filters and cross-filters

Clicks build filters. There is no brush.

- **Clicking a bin** appends two filters, `gte x0` and `lt x1` (`lte` for the last bin) (`:718`).
- **Clicking a category segment** appends `eq value`. Clicking `<empty>` appends `n` (is empty). The `other` segment is not clickable (`:731-736`).
- **Each filter becomes a removable chip.** Filters are ANDed in stdlib. A **+ Filter** builder offers the full operator set for each type: `eq ne gt lt gte lte c nc in nin n nn v nv` (docs cell `:22-51`, `opsFor` `:130-135`, `quickOps` `:136-140`).
- **Clicking a body cell** opens a menu of quick filters for that value, such as "is 181 / is not 181 / ≥ 181 / ≤ 181" (test at `:815-841`).

**Cross-filter semantics: every header summarises the same filtered rows, its own column's filters included.** Every header is computed from `all` (`summaryChart(summarize(all, c, …))`, `:452`), and `all` has passed through every filter. So clicking a bin in column A re-bins column A over the narrowed range as well, and shows no "total" background to compare against. This is the plain "summaries of the current result" model. It is not Mosaic's `crossfilter`, where a header's own selection does not filter that header. The notebook's docs cell says it in one line: "The charts summarise the rows after search and filters" (`:50`).

### Large data

All processing is in memory, synchronous, and repeated in full on every state change. Each `commit` calls `render()`, which re-runs `runState` over the whole array and `summarize` once per column (`render`, `:367-509`). Rows are appended 20 at a time as the scroll nears the bottom, and they stay in the DOM, with no virtualisation (`rows: batch = 20`, `:116`, `:463-486`; test `:843-862`). Nothing pushes work to a database: the notebook calls `applyDataTableOperations` on arrays only, although stdlib could do more (section 2.3). The notebook states no row-count limit. **Unverified:** how it behaves beyond a few thousand rows; it was not run.

### What the notebook does beyond the summaries

- A column-type picker per header that overrides stdlib's inferred type.
- Derived columns from a JavaScript expression with `row` in scope.
- Show and hide columns.
- Sorting by clicking a header: ascending, then descending, then none.
- Serialising the whole view as JSON state through `applyState(data, state)`.

Eleven test cells pin these behaviours (`:535-942`).

## 2. Observable's own summary charts

### 2.1 What the first-party docs say

**Sources.**

- Observable's own copy of the documentation page on GitHub Pages, https://observablehq.github.io/documentation/cells/data-table (read 2026-12-03; it carries a banner "⚠ This is old. Go to new documentation"). The page on observablehq.com, https://observablehq.com/documentation/cells/data-table, answered HTTP 429 with a "We're verifying your browser" interstitial on 2026-12-03; the Internet Archive's 2026-07-19 capture of it (`http://web.archive.org/web/20260719182239/https://observablehq.com/documentation/cells/data-table`) has the same text.
- The same text, with more detail, is in Observable's docs notebook [@observablehq/data-table-cell](https://observablehq.com/@observablehq/data-table-cell): version 1307, published 2023-11-07, licence `null`, read through the API on 2026-12-03.
- The earlier note read the live page on 2026-11-06. Nothing here contradicts it.

What the docs establish:

- **Chart kinds.** Each column has a "summary chart" at its top. The documentation's screenshot (`summaryChartHeadersPenguins.png`) shows the two kinds:
  - a categorical column drawn as **one horizontal bar split into labelled segments**, captioned "3 categories";
  - a numeric column drawn as a **histogram** with its min and max under it, plus a separate orange **∅ bar** at the right.
- **Hover.** "By sliding your mouse along the displayed values, you can see individual values for each histogram or bar chart segment." For a category the readout is "152 rows of the total, or 44%" with the value ("Adelie"). For a bin it is "62 rows of the total, or 18%" with the range "from 190 to 195".
- **Nulls and invalid values.** The ∅ bar "represents results that are invalid". Clicking it shows the invalid rows (the example is `NaN`), and clicking again de-selects them.
- **Selecting.** "By pressing the Command/Ctrl key while clicking on a summary chart, you can select partial results in a column. Only the selected results display". The column's background shading changes, and clicking the result again clears it.
- **Brushing.** In a histogram "you can define a selection range, which can be adjusted in size, or dragged to a new location". Clicking outside the range clears it.
- **Saving a selection.** A **Save** button turns the current chart selection into a filter that persists as a removable filter row. Selections and filters are two separate layers.
- **Text columns.** "If the column contains values that are best represented by text only, the summary charts display a descriptive message."
- **Row hover.** "Hovering over a row of data causes individual marks in the summary chart to highlight."
- **Rows and data sources.** Slice defaults to rows 0–1000. Data sources are Parquet, Arrow, CSV, TSV, JSON, SQLite attachments, any notebook cell holding an array of objects, or a database connection that meets the DatabaseClient specification.
- **Lineage.** "The summary charts are an extension of previous work on the Summary Table" ([@observablehq/summary-table](https://observablehq.com/@observablehq/summary-table)).

What the docs **do not** say. All of the following is **unverified**:

- how many bins a histogram uses, or how bins are chosen;
- how many categories show before a long tail is lumped together, and what the lump is called;
- how dates and booleans are summarised;
- whether the other columns' charts redraw against a selection made in one column. The phrase "Only the selected results display" is about the table's rows. The two screenshots in the docs show hover states, not a selection;
- any row-count or performance limit beyond the default slice.

### 2.2 The Summary Table notebook, which the docs name as the precursor

[@observablehq/summary-table](https://observablehq.com/@observablehq/summary-table): version 1948, published 2022-12-21. Its licence is **ISC, "Copyright 2021 Observable"** (document API, 2026-12-03). A banner added in December 2022 points readers to the data table cell (`summary-table@1948:6-9`). The notebook draws one *row* per column rather than charts in headers, and it does not filter. It is still the closest open, licensed Observable code for the charts themselves:

- **Column type** is decided by the first non-null value: `number` gives "continuous", `Date` gives "date", anything else gives "ordinal" (`_getType`, `:531-542`).
- **Categories** are drawn as a horizontal stacked `Plot.barX`. Above **100** categories the rest become "Other categories...". The caption is "N categories" (`_SmallStack`, `:317-372`). Missing values are counted under a "(missing)" category (`:181-183`).
- **Numbers and dates** are drawn as a `Plot.rectY` + `Plot.binX` histogram with Plot's default thresholds and a mean rule (`_Histogram`, `:374-441`). Plot's default is Scott's rule capped at 200 bins (`node_modules/@observablehq/plot/src/transforms/bin.js:366-367`, Plot 0.6.17 as installed).
- **Tooltips** come from `@mkfreeman/plot-tooltip` and read "N rows [a to b]" (`:403-421`).

### 2.3 Which of Observable's code is open

| Piece | Open? | Where |
|---|---|---|
| Row engine (filter, sort, slice, type coercion, derived columns) | **Yes**, ISC | `observablehq/stdlib@6f0fab7:src/table.js`. `__table` (`:670`) is exported as `applyDataTableOperations` (`src/index.js:11`); `getSchema` `:620`, `inferSchema` `:907`, `getTypeValidator` `:544`, `coerceToType` `:573`. npm `@observablehq/stdlib` 5.8.8 was published 2024-08-06 and nothing has been published since. |
| Database push-down of the same operations | **Yes**, ISC | `__query` (`src/table.js:152-167`): for a DatabaseClient source it runs `makeQueryTemplate(operations, source)` (`:324`), which turns filter, sort and slice into SQL. For an array it runs `__table`. A data table cell compiles to exactly this call: the exported module of `@observablehq/data-table-cell` contains `__query(bestPictureNominees,{from:…,sort:[],slice:…,filter:[],select:…},invalidation,"bestPictureNominees")` (`data-table-cell@1307:137`). |
| The table UI and the **summary charts** | **Not found in any public repository** | A case-insensitive grep for `summary` and `histogram` over `stdlib/src`, `notebook-kit/src`, `framework/src` and `inputs/src` matches only sidebar `<summary>` elements (`framework@85e843e:src/render.ts:213-219`, `src/client/sidebar*.{js,ts}`). The chart code lives in Observable's hosted notebook client, which is closed. |
| Notebook Kit's table display | Open, ISC, but **without summaries** | `notebook-kit@e154af4:src/runtime/display.ts:55-61`: the `"table"` display mode (used by SQL cells, `src/vite/observable.ts:656`) renders `Inputs.table(value)`. npm 2.12.0 was published 2026-11-24. |
| `Inputs.table` | Open, ISC | `inputs@275b531:src/table.js:53,101`: a `header` option takes a string or HTML element per column. This confirms the earlier note. npm 1.0.1 was published 2026-11-24; the earlier note had 1.0.0. |

The data-cell port exists because Notebook Kit dropped the data-table functions (`observablehq-stdlib-5-8-8@12` docs cell). Its interface, summary charts included, is the author's own code, not Observable's.

### 2.4 What Observable's current documentation shows

Observable's documentation collection for Notebooks 2.0, https://observablehq.com/@observablehq/-/collection/documentation, lists 25 notebooks (collection last updated 2026-11-28, read through `https://api.observablehq.com/collection/@observablehq/documentation` on 2026-12-03; the observablehq.com page itself answered 429). None of them documents a data table cell or summary charts. Three are relevant:

- **No data table cell mode in Notebooks 2.0.** The [Notebooks user guide](https://observablehq.com/@observablehq/notebooks-user-guide) (`@558`) lists the cell modes as TypeScript, Markdown, HTML, SQL, TeX, DOT, JavaScript and Observable JavaScript. Data table is not among them. The notebook format agrees: Notebook Kit's `CellMode` type is `js | ts | tsx | ojs | md | html | tex | dot | sql | sql.view | node | python | r` (`notebook-kit@e154af4:src/lib/notebook.ts:18-31`), with no table or chart mode. The same guide calls Notebooks 2.0 "an early beta" and says Observable is "rebuilding improved versions of features that existed in notebooks 1.0, including private notebook imports, database connectors, commenting, and the minimap"; the data table cell is not on that list. The old data-table documentation page now carries a "⚠ This is old. Go to new documentation →" banner that links to this collection.
- **Mosaic is built in.** The [Mosaic](https://observablehq.com/@observablehq/mosaic) notebook (`@37`) says "Observable has built-in support for Mosaic". A built-in `vg` is "a Mosaic API context configured to use Observable's default DuckDB client", so any attached file is a data source, and a built-in `vgplot` exposes the Mosaic vgplot module. Its interactive example, "coordinated histograms of arrival delay, departure time, and distance flown for a dataset of over 200,000 flights", is a cross-filter: one `vg.Selection.crossfilter()`, three `vg.rectY` histograms each reading `vg.from("flights-200k.parquet", {filterBy: $brush})`, and a `vg.intervalX({as: $brush})` brush on each (node 4 of `https://api.observablehq.com/document/@observablehq/mosaic`). It is three stacked charts, not a table with summary headers.
- **Inputs.table** is documented in the [Inputs](https://observablehq.com/@observablehq/inputs) notebook (`@814`) without summary headers.

**Verified:** Notebooks 2.0 has no data table cell (docs and notebook format), and it ships Mosaic with a documented brush-and-crossfilter example.

**Not verified:**
- Whether Notebooks 1.0 notebooks on observablehq.com still render and edit data table cells. observablehq.com answers 429 to automated requests, and no document says the 1.0 editor was switched off. So "Observable no longer offers the summary-header table" holds for Notebooks 2.0 only.
- **Observed by the maintainer, 2026-12-03:** working on observablehq.com, they could not find a way to create a new notebook that offers a data table cell. This matches the 2.0 cell-mode list above. It is one person's attempt, not a statement from Observable, and it does not say whether existing 1.0 notebooks still show their data table cells.
- Why the cell was left out of 2.0, and whether it is planned back. Nothing first-party says Mosaic replaces it; reading the two facts together as a replacement is an inference.

### 2.5 Observable's GitHub organisation and issue tracker

The organisation https://github.com/observablehq has 68 public repositories (GitHub API, 2026-12-03).

**No summary-chart code is public.** GitHub code search over the organisation (`--owner observablehq`, 2026-12-03) for `summaryChart`, `SummaryChart`, `summary chart`, `summary-chart`, `columnSummary` and `histogram crossfilter` returned no results. `applyDataTableOperations` matches only `stdlib/src/index.js`, the row engine in section 2.3. This extends section 2.3 from four repositories to the whole organisation, with one caveat: code search covers default branches only, and it hit its rate limit before `summary table` and `sparkline header` could run.

**Framework never supported the cell.** `framework@85e843e:docs/convert.md:383` (last changed in `dfb6bda`, 2024-08-29): "The `convert` command only supports code cell modes … It does not support non-code cell modes: data table and chart." It says to use the notebook's "Convert to SQL" or "Convert to JavaScript", or to "manually replace data table cells with `Inputs.table` (see #23 for future enhancements)".

**Framework issue #23, "Summary data table display"** ([observablehq/framework#23](https://github.com/observablehq/framework/issues/23)): opened 2023-10-18, labelled `enhancement`, **still open** on 2026-12-03. Its body: "We should have the equivalent of Observable's data table display for a nice visual summary of tabular data." In the thread:

- **Brushing is wanted.** Mike Bostock (GitHub profile: "Co-founder @observablehq") answered whether to port filtering: "I would like the visual summaries to support brushing/filtering, yes." ([2023-10-24](https://github.com/observablehq/framework/issues/23#issuecomment-1777860339))
- **Observable prototyped it on Mosaic.** Philippe Rivière (`Fil`, GitHub profile company `@observablehq`) showed "a quick prototype of this using mosaic" ([2023-11-01](https://github.com/observablehq/framework/issues/23#issuecomment-1789249492)):
  - the input is an SQL table definition such as `FROM 'my-file.parquet'`, and clicking column names builds an editable SQL query that "creates a VIEW in the DuckDB instance";
  - the rows are "shown as a series of (cross-filter) synchronized histograms, atop a table showing ~20 rows with infinite scroll (using Inputs.table)", so the charts sit above the table, not in its headers;
  - the cost he names: "quite a bit slower to boot than a javascript component, since the browser first needs to download and instantiate duckdb (wasm)", and "There's also room for a lightweight table component (I think we should just continue developing Inputs.table)";
  - the prototype was "defined in user-land, in the notebook" and is shown only as a screenshot. No code is linked, so it was not read.
- **quak is the pointer later readers were given.** A 2025-07-12 comment links quak's `lib/clients/DataTable.ts` as working "like the table in Observable", built on Mosaic. The comment is by a user, not Observable staff. No Observable staff comment follows it, and no linked pull request closes the issue.

**Mosaic's tracker gives the same answer.** [uwdata/mosaic#774](https://github.com/uwdata/mosaic/issues/774), "Looking for a Rich Table Component" (2025-05-28, closed 2025-07-12 by its author as not actionable), says Mosaic's built-in table "doesn't virtualize the data, it just appends DOM elements indefinitely". The two answers were Apple's Embedding Atlas (from Dominik Moritz, a Mosaic author) and quak (section 3.4 and 3.1).

**What this settles.** Observable has wanted brushable summary headers outside the hosted notebook since 2023. The one prototype its staff showed was Mosaic over DuckDB-WASM, and the feature has not shipped in Framework or Notebook Kit. The thread names the trade-off GaaS faces too: Mosaic's SQL engine scales, but the WASM boot is slow next to a plain JavaScript table.

## 3. Other open implementations of the pattern

### 3.1 quak (manzt/quak)

quak exists, and it is the closest open match to #233: a table widget with a cross-filtered summary chart in every column header, built on Mosaic.

- **What it is.** The README calls it "a scalable data profiler for quickly scanning large tables, capturing interactions as executable SQL queries", built on Mosaic, with "mouse over column summaries, cross-filter, sort, and slice rows" (`quak@41549f9:README.md`).
- **Licence:** MIT, "Copyright (c) 2024 Trevor Manz" (`LICENSE`).
- **Releases.** PyPI `quak` 0.3.5 was uploaded 2026-04-16. JSR has `@manzt/quak` 0.3.5, created 2026-04-16 (`jsr.io/@manzt/quak/meta.json`; `deno.json` names the package and publishes `lib/`). There is no npm package: npm `quak` is an unrelated 2016 package, and `@manzt/quak` answers 404. The last commit is the v0.3.5 tag, about 7.5 months before this note.
- **Framework coupling: none.** The widget is plain DOM in a shadow root, built with `htl`, `d3` and `@preact/signals-core`, and its classes extend `MosaicClient` (`deno.json` imports; `lib/clients/*.ts`). That is the same shape as the repo's Mosaic prototype, which already wraps Mosaic clients in Vue (earlier note).
- **Mosaic version.** quak pins **Mosaic `~0.18.0`** (`deno.json`). The repo pins 0.26.0, and the latest is 0.35.1 (npm, 2026-11-16). Porting quak's clients means moving them across 17 Mosaic minor versions. **Unverified:** how much of the API they use has changed.

**Data engine.** In the Jupyter widget, every Mosaic query goes from the browser to the Python kernel over anywidget messages. There DuckDB runs it, and the result comes back as Arrow IPC (`lib/widget.ts:25-80`; `src/quak/_widget.py:75-105`). In other words, it uses a custom server connector, with no DuckDB-WASM in the browser. The standalone demo uses `mc.wasmConnector()` instead (`lib/demo.ts:147-149`). So the same header clients run unchanged over a browser engine or a server engine; only the connector differs. The widget also exposes the current view as SQL (`widget.sql`, `README.md`).

**Header plots** (`lib/clients/DataTable.ts:294-312`). An Arrow `Int` or `Float` column, or a `Date` or `Timestamp` column, gets a `Histogram`. Every other column gets `ValueCounts`.

- **Histogram** (`lib/clients/Histogram.ts`). Bins come from `mplot.bin(column, { steps: 18 })`, about 18 bins computed in SQL (`:61`). A `GROUP BY x1, x2` count query takes the selection's predicate (`:89-95`). The SQL `NULL` bin is split off as `nullCount` (`:104-109`). The drawing (`lib/utils/CrossfilterHistogramPlot.ts`, d3, 125 × 40 px):
  - **grey background bars** hold the unfiltered bins, drawn once;
  - **coloured foreground bars** hold the filtered bins, redrawn on every update (`:78-91`, `:223-237`);
  - a separate **∅ null bin** at the left has its own background and foreground (`:168-212`);
  - hovering moves a value tick along the axis (`:286-314`).
- **Brushing.** `mplot.Interval1D` publishes the brush to the shared selection (`Histogram.ts:63-68`, `:115`).
- **ValueCounts** (`lib/clients/ValueCounts.ts:46-75`). One SQL query maps `NULL` to `'__quak_null__'`, counts by `CAST(col AS VARCHAR)`, then folds every value whose count is 1 into one `'__quak_unique__'` group. The drawing (`lib/utils/ValueCountsPlot.ts`) is one horizontal bar:
  - the **top 20** values as labelled segments (`thresh = 20`, `:209-222`);
  - the rest as **one striped "virtual" segment**, inside which each remaining value is still hoverable and selectable by position (`:228-260`, `virtualBin` `:305-323`);
  - a grey "unique" segment (`:262-277`);
  - a "null" segment (`:279-294`).
  - Clicking toggles a `clausePoint` for the value, and `__quak_null__` becomes a `NULL` match (`ValueCounts.ts:81-96`; `ValueCountsPlot.ts:105-108`).
  - Hovering writes "N rows (pct)" into the header's label (`:80-100`).
- **A suspected bug.** The null segment's `data.total` is set from `source.uniqueCount`, not `source.nullCount` (`ValueCountsPlot.ts:288-292`). It looks like a copy slip. **Unverified:** whether it shows up anywhere the user can see.

**Cross-filter semantics.** The table creates a single `Selection.crossfilter()` (`DataTable.ts:118`). Every header client and the row query are filtered by it, and Mosaic's `cross: true` (`mosaic@759471b:packages/mosaic/core/src/Selection.ts:85-87`) means a header's own clause does not filter that header. So brushing column A narrows every other column's foreground bars, while A keeps showing its full distribution with the brush on top. This is exactly the semantics #233 describes.

**Large data.**

- **Rows** come from SQL with `LIMIT 100 OFFSET n`, the next batch is prefetched, and rows are appended as the user scrolls (`DataTable.ts:95-97`, `:200-253`). There is no virtualisation.
- **Aggregates** use Mosaic's coordinator, which can pre-aggregate.
- **A workaround in quak.** It clears Mosaic's pre-aggregation cache whenever the active clause's predicate becomes null, citing a "mosaic-core bug: PreAggregator doesn't clear its cache when a selection is cleared" (`DataTable.ts:256-265`). Current Mosaic clears its state when the active clause's *source* changes, and returns `null` for a null predicate (`mosaic@759471b:packages/mosaic/core/src/preagg/PreAggregator.ts:223-239`). **Unverified:** whether the bug quak works around is still present in 0.26 or 0.35.

**Not in quak:** hovering a row highlights the row and the cell only (`DataTable.ts:344-354`, `:548-558`), not the chart marks. There are no filter chips; the selection is the filter state. There are no derived columns.

### 3.2 Mosaic itself

Mosaic 0.35.1 has **no** built-in table with summary headers. Its documentation examples include a `crossfilter` example and a "Sortable Table" (`vg.table`, `mosaic@759471b:docs/examples/table.md`). No example combines them, and a case-insensitive grep for `summar`, `profil` and `quak` across the repository finds only field-statistics docs and unrelated specs. What it provides is the parts:

- `Selection.crossfilter` (`Selection.ts:85-87`);
- `bin` with a default of **25 steps** (`packages/mosaic/sql/src/transforms/util/bin-step.ts:38`; the same default in the installed 0.26.0, `node_modules/@uwdata/mosaic-sql/src/transforms/util/bin-step.ts:38`);
- `Interval1D`;
- connectors.

All of these are already covered in the earlier note.

### 3.3 Buckaroo (buckaroo-data/buckaroo)

- **What it is.** A Jupyter and marimo dataframe viewer with "Histograms for every column […] including uniques and N/A" (`buckaroo@f6fbe55:README.md:78-79`).
- **Licence:** BSD-3-Clause (`LICENSE.txt`; PyPI licence text).
- **Releases.** PyPI `buckaroo` 0.15.11 was uploaded 2026-10-21, and npm `buckaroo-js-core` 0.15.11 (BSD-3-Clause) was published the same day. The repository's `packages/buckaroo-js-core/package.json` still says 0.12.0 at this commit.
- **Framework coupling: heavy.** React 18 or 19, `ag-grid-community` and `ag-grid-react` ^33, and Recharts (`packages/buckaroo-js-core/package.json`). Its histogram is a Recharts `BarChart` in an AG Grid cell renderer (`src/components/DFViewerParts/HistogramCell.tsx`).
- **Data engine.** Summaries are computed in Python, over pandas, polars or xorq, before they reach the browser:
  - **Numbers:** a 1 % and a 99 % quantile tail bucket, plus `np.histogram(meat, 10)` over the values in between (`buckaroo/customizations/pd_stats_v2.py:203-227`; `histogram.py:129-150`).
  - **Categories:** the top **7**, then "longtail", then "unique" (values seen once), then "NA" (`histogram.py:66-115`).
- **Interaction: none that filters.** The chart's click handler only logs (`HistogramCell.tsx:98-106`, "dumbClickHandler"). There is no brush and no cross-filter.

It is useful only as prior art for summarising the long tail: tail buckets for numbers, and splitting "longtail" from "unique".

### 3.4 Others, looked at briefly

- **Observable's Summary Table:** see section 2.2. ISC, no filtering.
- **Apple's Embedding Atlas** ([apple/embedding-atlas](https://github.com/apple/embedding-atlas), MIT, read at `42c5f3c`, 2026-12-02; npm `embedding-atlas` 0.26.0): Svelte 5 components over Mosaic (`packages/component/package.json` has peer dependencies `@uwdata/mosaic-core`/`mosaic-sql` `>=0.19.0` and `svelte >=5.0.0`). In mosaic#774 its maintainer offered it as a virtualised Mosaic table, but that table component was replaced on 2026-03-04 by an "instances view" (`d1d0b91`, "feat: instances view (replaces the table component) (#166)"), and its docs page `apple.github.io/embedding-atlas/table.html` now answers 404. The current `packages/viewer/src/charts/instances/Table.svelte` takes sort and row-highlight props and no per-column summaries. It was not read further.
- **Vega-Lite's interactive crossfilter example** exists (https://vega.github.io/vega-lite/examples/interactive_crossfilter.html, HTTP 200 on 2026-12-03). It is a set of linked histograms, not a table, and it was not read further.

## 4. Mapping the reference's behaviours

Sources by column:

- **Observable cell:** the hosted Data table cell; its implementation is closed.
- **data-cell:** the notebook of section 1.
- **Mosaic proto:** `packages/ui/app/components/plot/Table.vue` and its headers.
- **Meili proto:** `packages/ui/app/components/meili/index/DataTable.vue` and its headers.

In the table, GaaS component paths are relative to `packages/ui/app/components/`, `composables/…` paths to `packages/ui/app/`, and a bare `:line` in the data-cell column is a line of the notebook's compiled module (section 1).

| Behaviour | Observable cell (docs) | data-cell port | Mosaic proto | Meili proto | Open reference to read |
|---|---|---|---|---|---|
| Numeric header plot | Histogram, bin rule undocumented | ≤ 10 equal-width bins (`:679`) | `vg.bin` default 25 steps, grey total behind coloured filtered (`plot/table/header/Histogram.vue:42-61`) | **None**: min/max from `facetStats` driving a `USlider` (`meili/index/filter/plot/ContinuousBuilder.vue:83-101,197`) | quak `Histogram.ts` + `CrossfilterHistogramPlot.ts` (18 steps, total/filtered layers, null bin) |
| Categorical header plot | One segmented horizontal bar, "N categories" | Top 5 + `other` + `<empty>` segments (`:693`, `:731-733`) | Plot `barX`, filtered share drawn as a gradient inside each bar (`plot/table/header/Category.vue:255-290`, `:341`) | Stacked `barX` of facet hits (`meili/index/filter/plot/CategoryBuilder.vue:214-240`), paged with prev/next | quak `ValueCountsPlot.ts` |
| Long tail | Undocumented | Fixed top 5, rest → `other`, not clickable | Top 10, then any value ≥ 2.1 %, rest → "Other" (`Category.vue:206-238`; `composables/useFrequencyPartition.ts:10-30`). "Other" is clickable and filters on the literal value `'Other'`, which matches no tail row (`Category.vue:206-214`, `:341-349`, `:386-394`, `:408-419`; read, not run) | Top 15, then any value ≥ 1.5 % (`meili/index/filter/plot/CategoryBuilder.vue:38`, `:141`; `Categorical.vue:55-65` overrides neither). The rest is not drawn: the shown bars are rescaled to fill the whole bar (`CategoryBuilder.vue:135`, `:148-153`, `:214-251`), and the tail is reached only through facet paging (`:284-312`) | quak: top 20 + a striped tail segment whose values stay individually selectable; Buckaroo: top 7 + longtail + unique |
| Mostly unique columns | "Descriptive message" for text-like columns | "N unique values" text when all distinct and > 10 (`:727-729`) | Not handled | Not handled | quak folds count-1 values into a "unique" segment |
| Null / invalid | ∅ bar for invalid values (incl. NaN), clickable | Missing vs invalid counted separately; `<empty>` segment for categories only, no null bar in histograms | Handled, but wrongly (read, not run): clicking an empty-string segment clears the selection (`plot/table/header/Category.vue:386-405`), and a NULL category becomes the string `'null'` (`:410-414`), which matches no NULL row | No explicit handling found | quak: SQL NULL as ∅ bin and "null" segment, both selectable |
| Brush a range | Yes, resizable and draggable | **No**; clicking a bin adds `gte`/`lt` | `vg.intervalX` (`Histogram.vue:79`) | Slider | quak `Interval1D` (`Histogram.ts:63-68`) |
| Click a category | Cmd/Ctrl-click selects; Save → filter | Click → `eq` chip | `clausePoint` toggle (`Category.vue:386-428`); clicking "Other" selects the literal value `'Other'` | Facet filter | quak `clausePoint` incl. NULL (`ValueCounts.ts:91-96`) |
| Other headers redraw | **Unverified** | Yes, but over all filters including the column's own (`:452`) | Depends on the Selection passed in. `playground/app/pages/test/mosaic.vue:189` uses `Selection.crossfilter()` (own clause excluded); `meili-with-mosaic.vue:28-29` uses `Selection.intersect` (own clause included) | Yes, but over all filters including the column's own: a header's `addFilter` reaches its own facet search (`meili/index/DataTable.vue:71`, `:112-119`, `:138`; `meili/index/filter/plot/CategoryBuilder.vue:59-90`) | quak: one `Selection.crossfilter()` (`DataTable.ts:118`) |
| Hover readout | "n rows of the total, or p%" + value or range | "n rows (p%)" + label (`:750-761`) | "value: count (percent)" (`Category.vue:375-385`); histogram shows a range via `PlotRange` | Pointer label on bars (`CategoryBuilder.vue:222-240`) | quak "N rows (pct)" (`ValueCountsPlot.ts:80-100`) |
| Row hover → mark highlight | Yes | Yes (`:487-492`, `:762`) | No | No | data-cell (no licence: read only); quak does not do it |
| Filter state as editable list | Filter rows + Save from selection | Chips + builder, JSON state (`applyState`) | Selection only | Filter builder | stdlib's operation format (ISC) |
| Large data | Default slice 0–1000; DB sources pushed down as SQL | In memory, full recompute per change, rows appended 20 at a time | DuckDB-WASM SQL; `UTable` client pagination (earlier note) | Server-side search and facets | quak: SQL `LIMIT 100` + prefetch, Mosaic pre-aggregation, connector-agnostic |

## 5. Comparison

| | Observable data table cell | @tomlarkworthy/data-cell | Observable Summary Table | quak | Buckaroo |
|---|---|---|---|---|---|
| Licence | Closed product surface | **None declared** (API `license: null`) | ISC, © 2021 Observable | MIT | BSD-3-Clause |
| Can GaaS copy code (ADR 0007) | No | No (read only) | Yes, with a `REUSE.toml` entry | Yes, with a `REUSE.toml` entry | Yes, but React-bound |
| Framework coupling | n/a | Vanilla DOM + Plot | Plot + htl | Vanilla DOM + d3 + signals, Mosaic clients | React + AG Grid + Recharts |
| Data engine | stdlib arrays, or SQL push-down to a DatabaseClient | stdlib arrays (ISC engine) | In-memory d3 | Mosaic over DuckDB: kernel (server) or WASM connector | pandas/polars in Python |
| Numeric summary | Histogram + ∅ | ≤ 10 bins | Plot default (Scott, ≤ 200) | 18 steps + ∅, total vs filtered | 10 bins + 1 %/99 % tails + NA |
| Category long tail | Undocumented | Top 5 + other | Top 100 + other | Top 20 + selectable tail + unique + null | Top 7 + longtail + unique + NA |
| Filter by plot | Cmd-click, brush, Save as filter | Click only, as chips | None | Brush, click | None |
| Cross-filter semantics | Unverified | Summaries of the filtered rows (own column included) | n/a | Crossfilter (own clause excluded) | n/a |
| Latest release | n/a | Notebook @68, 2026-12-02 | Notebook @1948, 2022-12-21 | 0.3.5, 2026-04-16 (PyPI, JSR) | 0.15.11, 2026-10-21 (PyPI, npm) |

## 6. How large the tables get

#233 lists this under "To research" as the item that decides where the data lives and is queried. **No size was measured here.** GaaS has no production deployment, only throwaway development environments (`AGENTS.md:12`), so its own database holds no real analyses to count, and this pass queried no Galaxy server. The only figure in either note, the earlier note's "~10k rows" comparison row, has no source. What follows is what GaaS and Galaxy record about a dataset's size today, which fixes how a size could be measured, and where those records fall short.

### 6.1 What GaaS records and does today

- **A line count, sometimes.** Each dataset row keeps Galaxy's metadata in a `galaxy_metadata` JSONB column whose type has an optional `data_lines` (`packages/nuxt-galaxy/src/runtime/server/db/schema/galaxy/datasets.ts:29-34`, `:51`). The sync copies it from Galaxy's `metadata_data_lines`, falling back to `0` when Galaxy sends none (`packages/nuxt-galaxy/src/runtime/server/utils/grizzle/sync/output.ts:295`, `:389`; `packages/nuxt-galaxy/src/runtime/server/utils/grizzle/datasets/input.ts:87`). A dataset uploaded from the Datasets page is stored with `data_lines: 0` (`packages/nuxt-galaxy/src/runtime/server/utils/grizzle/datasets.ts:177-181`). So a stored `0` means either "no lines" or "not known". The analysis page shows the value as "N lines" when it is not zero (`packages/ui/app/components/galaxy/analysis/IoDataset.vue:28`, `:89-90`).
- **No stored record count for a FASTA.** GaaS keeps `data_lines` but not Galaxy's `sequences`: neither the `galaxy_metadata` type nor blendtype's `GalaxyDataset` has it (`datasets.ts:29-34`; `packages/blendtype/src/types/dataset.ts:1189-1211`). For a FASTA, `data_lines` counts header and sequence lines together (6.2), so it is not the number of records #60 would list. One results view does count records in the browser: it parses each input FASTA with `seqparse` and shows "(N sequences)" (`playground/app/workflows/satelliteFinder/0.11/results.vue:5-6`, `:97`, `:135`), as #60 notes.
- **A byte size.** The sync streams every output from Galaxy into Supabase Storage (`output.ts:189`, `:232`), and the analysis page reads each stored object's `metadata.size` to show it (`packages/ui/app/components/galaxy/analysis/IoDatasetsList.vue:18-32`).
- **No row or byte cap in GaaS's code.** A search of `packages/nuxt-galaxy/src`, `packages/ui/app` and `packages/blendtype/src` for size and row limits found none. The one byte ceiling in the repository is the local Supabase CLI's storage setting, `file_size_limit = "50MB"` (`packages/nuxt-galaxy/supabase/config.toml:99-102`); the two buckets are created without a limit of their own (`packages/nuxt-galaxy/src/runtime/server/db/migrations/20260206115542_buckets/migration.sql:3-10`). The upload form turns an HTTP 413 into "File is too large. Please upload a smaller file." (`packages/ui/app/components/dataset/upload.vue:40-41`). **Unverified:** whether that limit also stops the sync's streamed copy of a larger output; it was not run.
- **How results views read files.** Three results views exist: the app-wide one (`playground/app/workflows/results.vue`), a name-level one (`playground/app/workflows/satelliteFinder/results.vue`), and `satelliteFinder/0.11/results.vue`. Only the last reads files. It downloads every input and output file of the analysis whole into the browser (`packages/nuxt-galaxy/src/runtime/app/queries/supabase/datasetsBlob.ts:41-66`) and shows each output as text in a `<pre>` (`playground/app/workflows/satelliteFinder/0.11/results.vue:46-61`, `:173`). It parses the input FASTA files (above) but no tabular output, so no results view today says how many rows a tabular output has. Downloading and parsing whole files in the browser is the client-side model that the engine choice weighs.

### 6.2 What Galaxy records about a dataset's size

Read at `galaxyproject/galaxy@fe50ef4` (`release_26.1`). The same rules hold at `release_22.05` (`3e511c1`), the release the Pasteur Galaxy ran when `docs/workflow-graph-design.md:21-22` was written; 22.05 line numbers are given where they differ. Releases between the two were not read.

- **`file_size`**, in bytes, is in a dataset's `detailed` view (`lib/galaxy/managers/hdas.py:555`; 22.05 `:358`), which is the default view of `GET /api/histories/{history_id}/contents/{id}` (`lib/galaxy/webapps/galaxy/services/history_contents.py:1236-1246`). That is the call blendtype's `getDatasetEffect` makes (`packages/blendtype/src/datasets.ts:13`).
- **Metadata** comes in the same response as flat `metadata_<name>` keys (`lib/galaxy/managers/datasets.py:827-840`; 22.05 `:703`). An optional element whose value is `None` is left out of the response (`:740-741`; 22.05 `:610`).
- **Text datasets: `data_lines`**, optional, the count of non-blank lines that do not start with `#` (`lib/galaxy/datatypes/data.py:1050-1058`, `:1084-1103`).
- **Tabular datasets: `data_lines`, `columns`, `column_types` and `column_names`** (`lib/galaxy/datatypes/tabular.py:96-117`). The metadata scan stops at `MAX_DATA_LINES = 100000` (`:80`, `:405`). If the file goes on past that line, `data_lines` and `comment_lines` are cleared to `None` (`:540-545`; 22.05 `:43`, `:328`, `:463`). So a tabular dataset with more than 100,000 data lines arrives without `metadata_data_lines`, and GaaS stores `0` for it (6.1). For such a file, when it is over 1 MiB, Galaxy's blurb carries an estimate extrapolated from the first 1 MiB, written "~N lines", followed by the column count (`data.py:1070-1082`, `:1117-1138`; `tabular.py:126-131`). GaaS stores that blurb as `misc_blurb` (`output.ts:296`).
- **FASTA datasets: `sequences`**, optional, the record count (`lib/galaxy/datatypes/sequence.py:107-109`; 22.05 `:92-94`). It counts every line that starts with `>`, while `data_lines` counts every non-empty line, headers and sequence lines alike (`Fasta.set_meta`, `:374-390`; at 22.05 `Fasta` inherits `Sequence.set_meta`, `:96-113`). Neither has a size cut-off.

### 6.3 How a size could be measured

1. **Pick the datasets.** They are the first consumer's real inputs or outputs (#233 "To grill" item 1): the multi-FASTA files users upload, which #60's open question 6 also asks about ("How large do the uploads and assemblies get?"), or the tabular outputs of the workflow whose results view would hold the component.
2. **Read Galaxy's record of each** with `GET /api/histories/{history_id}/contents/{id}` on the Galaxy that holds it: `file_size`; for a tabular dataset `metadata_data_lines` and `metadata_columns`, where a missing `metadata_data_lines` means more than 100,000 data lines and `misc_blurb` holds only an estimate; for a FASTA `metadata_sequences`.
3. **Or count GaaS's copy.** `storage.objects.metadata` gives the bytes; counting the stored file's lines, or its `>` lines, gives rows or records. GaaS's `galaxy_metadata.data_lines` alone does not answer it, for the reasons in 6.1.

## 7. Open questions for the grilling

1. **Cross-filter semantics.** There are three models:
   - **crossfilter:** a header ignores its own filter (Mosaic `Selection.crossfilter`, quak);
   - **summaries of the result:** every header, its own included, shows the filtered rows (data-cell; `Selection.intersect` in `meili-with-mosaic.vue`; the Meilisearch prototype, whose header filters reach their own facet search). Crossfilter on Meilisearch would take one facet search per header that leaves out that header's filter;
   - **both layers:** a total background with a filtered foreground (quak, the Mosaic prototype's histogram).

   The issue says "the rows the other columns' filters leave", which describes crossfilter.
2. **Brush or click for numbers?** Observable's cell, quak and the Mosaic prototype brush. data-cell turns a bin click into `gte`/`lt` filters.
3. **Selection or filter list.** Observable keeps a transient chart selection apart from saved filter rows. data-cell has only filter chips. quak and the Mosaic prototype have only the selection. Which model, if any, is visible to the user and persisted?
4. **The long-tail rule.** Options are a fixed top N (5, 7, 20 or 100 in the sources above), the prototypes' frequency thresholds (Mosaic: top 10, then ≥ 2.1 %; Meilisearch: top 15, then ≥ 1.5 %), or quak's tail segment whose values stay selectable. Should a "unique" bucket for count-1 values be split out, as quak and Buckaroo do?
5. **Null and invalid.** Should an SQL NULL, an empty string, `NaN` and a value that fails its column type be one ∅ category or several? Observable calls the ∅ bar "invalid", data-cell separates missing from invalid, and quak only knows NULL.
6. **Engine and connector.** quak shows the same Mosaic header clients running over a server-side DuckDB through a custom connector (`widget.ts`, `_widget.py`), and over WASM in its demo. For GaaS that would mean a Nitro endpoint as the connector, with the access-control question the earlier note raised for `rest`/`socket` connectors. Is that a third option beside DuckDB-WASM and Meilisearch facets?
7. **Table size.** #233 says the size of the tables decides where the data lives and is queried (#233's second "To research" item, and item 6 above), and no size was measured (section 6). The first consumer (issue item 1) decides which datasets to measure: a multi-FASTA's record count (Galaxy's `metadata_sequences`, which GaaS does not store) or a tabular output's rows and columns. Are they measured before the engine is chosen, with the procedure in 6.3? Is a largest supported table part of the component's contract, and if so, what does the component do with a table past it?
8. **Mosaic versions.** quak pins Mosaic 0.18, the repo pins 0.26, and the latest is 0.35.1. Borrowing quak's clients means porting them forward. Is a Mosaic upgrade part of this work?
9. **Reuse or rewrite, and licensing.** quak (MIT), Summary Table (ISC) and stdlib (ISC) can be copied with a `REUSE.toml` entry naming their authors. data-cell cannot, unless its author licenses it. Which of these, if any, is vendored rather than read?
10. **Row hover highlighting marks.** Observable and data-cell do it, while quak and both prototypes do not. Is it in scope?
11. **Column kinds in a first version.** This extends issue item 3. The sources summarise dates as histograms (data-cell, quak) and fold booleans into categories (data-cell). None of them summarises lists or free text beyond "N unique values".
12. **Exposing the view.** quak exposes the view as SQL, Observable offers "Convert to SQL", and data-cell serialises its state as JSON. Does a GaaS consumer need the filter state out of the component, for a URL, a results view or a download?
13. **Words.**
    - The component needs a glossary name (issue item 5).
    - The glossary's **Bucket** entry lists "bin" under *Avoid*, for intervals of a usage-statistics trend. A histogram bin in this component is a different concept, so user-visible copy should check that it does not collide.

## 8. What could not be verified

- **Observable's docs page on observablehq.com** answered HTTP 429 with a bot check on 2026-12-03. The text above is from Observable's GitHub Pages copy (https://observablehq.github.io/documentation/cells/data-table, marked "This is old"), the 2026-07-19 Internet Archive capture, and Observable's own docs notebook (2023-11-07).
- **Observable's summary-chart implementation** is in the hosted client and not in any public repository searched (stdlib, notebook-kit, framework, inputs). The docs leave the following undocumented, so they stay unverified:
  - bin count and bin rule;
  - the category cut-off;
  - date and boolean rendering;
  - whether other headers redraw against a selection;
  - performance limits.
- **data-cell's behaviour at scale.** The notebook was read, not run.
- **quak's code under Mosaic 0.26 or 0.35.** quak pins 0.18, and its pre-aggregator workaround and null-segment `total` slip were read, not run.
- **How large the tables get** (#233's third "To research" item). No row, record or byte count of any dataset GaaS would feed the component was measured: GaaS has no production data (`AGENTS.md:12`), and no Galaxy server or database was queried. The earlier note's "~10k rows" row is an illustrative size with no source. Section 6 gives what GaaS and Galaxy record and how a size could be measured. Within it, also unverified:
  - whether the local 50 MB Storage limit stops the sync's copy of a larger output;
  - the rules of 6.2 at the Galaxy releases between 22.05 and 26.1, which were not read;
  - any of those rules at run time: Galaxy's source was read, not run.

## 9. Sources

Fetched or queried 2026-12-03 unless stated otherwise.

- **Notebooks and their metadata:**
  - https://api.observablehq.com/@tomlarkworthy/data-cell.js?v=4 (`@68`, sha256 `5f605cc0…710a2`)
  - https://api.observablehq.com/document/@tomlarkworthy/data-cell (`license: null`)
  - https://api.observablehq.com/@tomlarkworthy/observablehq-stdlib-5-8-8.js?v=4 (`@12`) and its `document` (`license: null`)
  - https://api.observablehq.com/document/@tomlarkworthy/sticky (`license: null`)
  - https://api.observablehq.com/document/@tomlarkworthy/stdlib-table (404)
  - https://api.observablehq.com/@observablehq/summary-table.js?v=4 (`@1948`, sha256 `4b933dfa…6d2af0`) and its `document` (`license: isc`)
  - https://api.observablehq.com/@observablehq/data-table-cell.js?v=4 (`@1307`) and its `document`
- **Observable Notebooks 2.0 documentation:** https://api.observablehq.com/collection/@observablehq/documentation (25 listings, updated 2026-11-28), and the notebooks https://api.observablehq.com/@observablehq/notebooks-user-guide.js?v=4 (`@558`), https://api.observablehq.com/@observablehq/mosaic.js?v=4 and https://api.observablehq.com/document/@observablehq/mosaic (`@37`) and https://api.observablehq.com/@observablehq/inputs.js?v=4 (`@814`), all read 2026-12-03.
- **Observable's GitHub organisation:** https://github.com/observablehq (68 repositories); https://github.com/observablehq/framework/issues/23 and its comments; `observablehq/framework@85e843e:docs/convert.md:381-383`; https://github.com/uwdata/mosaic/issues/774; https://github.com/apple/embedding-atlas at `42c5f3c`. All read 2026-12-03.
- **Observable documentation:** https://observablehq.github.io/documentation/cells/data-table (Observable's GitHub Pages copy, marked "This is old", read 2026-12-03). The observablehq.com page answered 429; its archive capture http://web.archive.org/web/20260719182239/https://observablehq.com/documentation/cells/data-table has the same text and the screenshots `summaryChartHeadersPenguins.png` and `summaryChartAdelieOnly.png`.
- **Source, at the commits in the citation conventions:**
  - https://github.com/observablehq/stdlib
  - https://github.com/observablehq/notebook-kit
  - https://github.com/observablehq/inputs
  - https://github.com/observablehq/framework
  - https://github.com/manzt/quak
  - https://github.com/uwdata/mosaic
  - https://github.com/buckaroo-data/buckaroo
  - https://github.com/galaxyproject/galaxy (`release_26.1` and `release_22.05`; files `lib/galaxy/datatypes/{data,tabular,sequence}.py`, `lib/galaxy/managers/{datasets,hdas}.py`, `lib/galaxy/webapps/galaxy/services/history_contents.py`)
- **Registries:**
  - npm: `@observablehq/stdlib` (5.8.8, 2024-08-06), `@observablehq/notebook-kit` (2.12.0, 2026-11-24), `@observablehq/inputs` (1.0.1, 2026-11-24), `@observablehq/framework` (1.13.4, 2026-03-02), `@uwdata/mosaic-core`, `@uwdata/vgplot` and `@uwdata/mosaic-inputs` (0.35.1, 2026-11-16), `buckaroo-js-core` (0.15.11, 2026-10-21), `quak` (unrelated, 2016), `@manzt/quak` (404)
  - PyPI: `quak` (0.3.5, 2026-04-16), `buckaroo` (0.15.11, 2026-10-21)
  - JSR: https://jsr.io/@manzt/quak/meta.json (0.3.5, 2026-04-16)
- **Other:** https://vega.github.io/vega-lite/examples/interactive_crossfilter.html (existence only)
- **In this repository:**
  - `docs/design/explorer-table-research.md`
  - `packages/ui/app/components/plot/table/header/{Histogram,Category}.vue`
  - `packages/ui/app/composables/useFrequencyPartition.ts`
  - `packages/ui/app/components/meili/index/filter/plot/{CategoryBuilder,ContinuousBuilder}.vue`
  - `playground/app/pages/test/{mosaic,meili-with-mosaic}.vue`
  - `node_modules/@observablehq/plot/src/transforms/bin.js` (0.6.17)
  - `node_modules/@uwdata/mosaic-sql/src/transforms/util/bin-step.ts` (0.26.0)
  - for section 6: `AGENTS.md`, `docs/workflow-graph-design.md`, `packages/nuxt-galaxy/src/runtime/server/db/schema/galaxy/datasets.ts`, `packages/nuxt-galaxy/src/runtime/server/utils/grizzle/{datasets,datasets/input,sync/output}.ts`, `packages/nuxt-galaxy/src/runtime/server/db/migrations/20260206115542_buckets/migration.sql`, `packages/nuxt-galaxy/supabase/config.toml`, `packages/nuxt-galaxy/src/runtime/app/queries/supabase/datasetsBlob.ts`, `packages/blendtype/src/{datasets,types/dataset}.ts`, `packages/ui/app/components/galaxy/analysis/{IoDataset,IoDatasetsList}.vue`, `packages/ui/app/components/dataset/upload.vue`, `playground/app/workflows/satelliteFinder/0.11/results.vue`
- **Issues:** #233 and #60 on the GaaS tracker, read with `glab issue view` on 2026-12-03.
