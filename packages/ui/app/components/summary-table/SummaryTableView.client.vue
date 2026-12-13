<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { SelectionClause } from '@uwdata/mosaic-core'
import type { VNode } from 'vue'
import type { ColumnCategories } from '../../composables/summaryTable/columnCategories'
import type { ColumnHistogram } from '../../composables/summaryTable/columnHistogram'
import type { SummaryTableRow, SummaryTableRows, SummaryTableSort } from '../../composables/summaryTable/summaryTableRows'
import type { SummaryTableColumnConfig, SummaryTableColumnKind, SummaryTableColumns, SummaryTableFormat, SummaryTableSource } from '../../types/summaryTable'
import { clauseMatch, Selection } from '@uwdata/mosaic-core'
import { log } from 'evlog/client'
import { connectColumnCategories } from '../../composables/summaryTable/columnCategories'
import { connectColumnHistogram } from '../../composables/summaryTable/columnHistogram'
import { isNumbersType } from '../../composables/summaryTable/columnTypes'
import { errorText } from '../../composables/summaryTable/errorText'
import { onFiltersCleared } from '../../composables/summaryTable/onFiltersCleared'
import { hitsPredicate, searchHitsQuery, searchPredicate } from '../../composables/summaryTable/searchColumn'
import { connectSummaryTableRows, ROWS_PAGE_SIZE } from '../../composables/summaryTable/summaryTableRows'
import { usePageEngine } from '../../composables/usePageEngine'
import { SUMMARY_TABLE_CEILING } from '../../types/summaryTable'
import SummaryTableCategories from './SummaryTableCategories.vue'
import SummaryTableHistogram from './SummaryTableHistogram.vue'

/**
 * The summary table itself, in the browser only (`SummaryTable` wraps it):
 * the source is loaded into the page engine, and its rows are fetched a page
 * at a time as the reader scrolls. Each column carries a column summary in
 * its header, and filtering one filters the rows and every other summary, as
 * the search box over the text columns does.
 */
const props = withDefaults(defineProps<{
  source: SummaryTableSource
  /** The largest CSV or TSV source loaded, in bytes; a larger one is refused. */
  ceiling?: number
  /** How each column is presented, by column name. */
  columns?: SummaryTableColumns
  /** The filter state shared with the page; the table makes its own when none is given. */
  selection?: Selection
}>(), { ceiling: SUMMARY_TABLE_CEILING })

const emit = defineEmits<{
  /**
   * The name of the table loaded in the page engine, once its rows are
   * connected, and `undefined` just before a table whose name was emitted is
   * dropped: whenever the file
   * is loaded again under a new name (`loadKey`, the ceiling, a retry) and
   * on unmount. Sibling plots query it by that name.
   */
  tableName: [name: string | undefined]
}>()

/** How long a signed URL lives: a Parquet source is read through it for as long as the table is open. */
const SIGNED_URL_SECONDS = 60 * 60

const UButton = resolveComponent('UButton')

const supabase = useSupabaseClient()
const engine = usePageEngine()
// Read once: the column summaries and the rows are connected to it, so a
// `selection` the parent swaps for another later is not followed.
const selection = props.selection ?? Selection.crossfilter()

/** The table of rows, whose root is the element that scrolls them. */
const rowsTable = useTemplateRef<{ $el?: HTMLElement }>('rowsTable')

/**
 * Show the first row again. The rows start again from the first one when
 * the filters or the sort change, and the view of them does too: left where
 * the reader had scrolled to, it would show the last of the rows now
 * fetched, and fetch every page on its way there.
 */
function scrollToFirstRow() {
  const root = rowsTable.value?.$el
  if (root)
    root.scrollTop = 0
}

/** Whether any filter narrows the rows. */
const filtering = ref(false)
function onFilterChange() {
  filtering.value = selection.clauses.some(clause => clause.predicate)
  scrollToFirstRow()
}
// A shared filter state may hold filters already.
onFilterChange()
selection.addEventListener('value', onFilterChange)
onBeforeUnmount(() => selection.removeEventListener('value', onFilterChange))

/** Clear every filter: each column summary drops what it drew of its own. */
function clearFilters() {
  selection.reset()
}

/** How long typing must pause before the search box filters the rows, in ms. */
const SEARCH_DEBOUNCE_MS = 250

/** The search box's text, and the last text it asked to filter by. */
const searchInput = ref('')
let searchAsked = ''
let searchTimer: ReturnType<typeof setTimeout> | undefined
/**
 * Counts the texts asked for, and the searches cancelled: a text whose hits
 * are read once a later text was asked for, or the search cancelled, is not
 * published.
 */
let searchGeneration = 0

/** What the search reads: the loaded table, its search column and its row column. */
interface SearchTarget {
  table: string
  searchColumn: string
  rowColumn?: string
}

/** The loaded table's search target, while it has a search column. */
let searchTarget: SearchTarget | undefined

/**
 * The search the selection filters by: its text, empty for none, and its hits
 * (`searchHitsQuery`), which a table with no row column has none of.
 */
interface AppliedSearch {
  text: string
  hits?: string
}
let searchApplied: AppliedSearch = { text: '' }

/**
 * A text whose hits could not be read, while the box still holds it: the
 * rows stay filtered by the applied search, `kept`, and the reader is told
 * so. `message` is `errorText`'s, with no signed URL's token.
 */
const searchFailure = ref<{ text: string, message: string, kept: string }>()
const searchFailureId = useId()
const searchFailureText = computed(() => {
  const failure = searchFailure.value
  if (!failure)
    return undefined
  // "Not filtered: " opens it, as a column summary's does, which the
  // benchmark reads as the page saying something failed.
  const said = `Not filtered: searching for “${failure.text}” failed (${failure.message}).`
  return failure.kept ? `${said} Still filtered by “${failure.kept}”.` : said
})

/** Drop hits of the loaded table `table` that no clause filters by any more. */
function dropHits(table: string, hits: string | undefined) {
  if (!hits)
    return
  engine.dropDerived(table, hits).catch((cause) => {
    log.warn({ action: 'summary_table:search_drop_failed', tag: 'SummaryTableView', table, error: errorText(cause) })
  })
}

/**
 * Empty the search box and stop any search on its way, and answer the search
 * the selection filtered by, which the caller takes out of it.
 */
function cancelSearch(): AppliedSearch {
  clearTimeout(searchTimer)
  searchGeneration++
  searchAsked = ''
  searchInput.value = ''
  searchFailure.value = undefined
  const applied = searchApplied
  searchApplied = { text: '' }
  return applied
}

/** The source of the search clause; `Selection.reset()` empties the box through it. */
const searchSource = {
  reset() {
    // The reset takes the clause out of the selection: its hits go with it.
    const applied = cancelSearch()
    if (searchTarget)
      dropHits(searchTarget.table, applied.hits)
  },
}

// A search not applied yet, while typing settles or its first hits are read,
// has no clause in the selection, so `Selection.reset()` does not reach its
// source: clearing every filter cancels it here instead. A clause published
// as soon as the reader types would be reached, but none filters nothing:
// the selection drops one with no predicate, one with a predicate sends every
// query again, and one every client skips leaves a client's own query (a
// sort, the next page) with no filter at all while it is the latest. Once a
// search applies, its clause's reset has cancelled it already, and this
// finds nothing left to cancel.
onBeforeUnmount(onFiltersCleared(selection, () => searchSource.reset()))

/**
 * The search box's filter of `text`, with Mosaic's `clauseMatch` metadata:
 * the rows among its hits `hits`. A table with no row column has none, and
 * is filtered by its search column, which was lower-cased once, at load.
 */
function searchClause(target: SearchTarget, { text, hits }: AppliedSearch): SelectionClause {
  let predicate = null
  if (text && hits && target.rowColumn)
    predicate = hitsPredicate(target.rowColumn, hits)
  else if (text)
    predicate = searchPredicate(target.searchColumn, text)
  return { ...clauseMatch(target.searchColumn, text, { source: searchSource }), predicate }
}

/**
 * Filter by `text`: its hits are read once (#303), then its clause replaces
 * the applied one, unless another text was asked for, or the search
 * cancelled, meanwhile. When its hits cannot be read, the applied search
 * stays and the reader is told so (`searchFailure`); asking for it again, or
 * for none, works as ever.
 */
async function publishSearch(text: string) {
  const target = searchTarget
  // The box no longer holds the text that failed, if one did.
  searchFailure.value = undefined
  if (text === searchAsked || !target)
    return
  searchAsked = text
  const generation = ++searchGeneration
  const isCurrent = () => generation === searchGeneration && target === searchTarget
  let hits: string | undefined
  if (text && target.rowColumn) {
    try {
      hits = await engine.derive(target.table, searchHitsQuery(target.table, target.searchColumn, target.rowColumn, text))
    }
    catch (cause) {
      if (isCurrent()) {
        searchAsked = searchApplied.text
        searchFailure.value = { text, message: errorText(cause), kept: searchApplied.text }
        log.error({ action: 'summary_table:search_failed', tag: 'SummaryTableView', table: target.table, error: searchFailure.value.message })
      }
      return
    }
    if (!isCurrent()) {
      dropHits(target.table, hits)
      return
    }
  }
  const replaced = searchApplied
  searchApplied = { text, hits }
  selection.update(searchClause(target, searchApplied))
  // After the update: no query sent from here on reads the replaced hits,
  // and the engine drops them after every query sent before.
  dropHits(target.table, replaced.hits)
}

watch(searchInput, (text) => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => void publishSearch(text), SEARCH_DEBOUNCE_MS)
})

/**
 * Empty the search box, and drop its filter with the table it searched. The
 * hits go with the table (`PageEngine.drop`).
 */
function dropSearch() {
  const applied = cancelSearch()
  const target = searchTarget
  searchTarget = undefined
  if (applied.text && target)
    selection.update(searchClause(target, { text: '' }))
}

/** The cell slots given (`<column>-cell`), passed through to `UTable`. */
const slots = useSlots()
function cellSlots() {
  return Object.keys(slots).filter(name => name.endsWith('-cell'))
}

/** The loaded table's name in the page engine, once its rows are connected. */
const tableName = ref<string>()
const tableRows = shallowRef<SummaryTableRows>()
const loadError = ref<string>()
/** A CSV or TSV source above the ceiling: its size, and where to download it instead. */
const refusal = ref<{ size: number, ceiling: number, downloadUrl: string }>()

const loadedColumns = computed(() => tableRows.value?.columns.value ?? [])
const rows = computed(() => tableRows.value?.rows.value ?? [])
const total = computed(() => tableRows.value?.total.value)
const rowsInTable = computed(() => tableRows.value?.rowsInTable.value)
const searchable = computed(() => tableRows.value?.searchable.value ?? false)
const error = computed(() => loadError.value ?? tableRows.value?.error.value?.message)

/**
 * The columns drawn, as the columns configuration says: those with an
 * `order` first, from the lowest up, then the others in table order, the
 * hidden ones left out.
 */
const drawnColumns = computed(() => {
  const config = props.columns ?? {}
  const ordered = loadedColumns.value
    .map((column, position) => ({ ...column, position, order: config[column.name]?.order }))
    .filter(column => !config[column.name]?.hidden)
  return ordered.sort((a, b) =>
    a.order === undefined
      ? (b.order === undefined ? a.position - b.position : 1)
      : (b.order === undefined ? -1 : a.order - b.order || a.position - b.position))
})

/** How the rows are sorted, if they are: by one column at a time. */
const sort = ref<SummaryTableSort>()

/** How column `name` sorts the rows, in `aria-sort`'s words; the sort button says it in text, since `UTable` sets no attribute on a header cell. */
function sortState(name: string) {
  if (sort.value?.column !== name)
    return 'none'
  return sort.value.descending ? 'descending' : 'ascending'
}

const SORT_ICON = {
  none: 'i-lucide-arrow-up-down',
  ascending: 'i-lucide-arrow-up-narrow-wide',
  descending: 'i-lucide-arrow-down-wide-narrow',
} as const

/** Sort by column `name` ascending, then descending, then not at all; another column starts again. */
function cycleSort(name: string) {
  const state = sortState(name)
  sort.value = state === 'none'
    ? { column: name, descending: false }
    : state === 'ascending' ? { column: name, descending: true } : undefined
  tableRows.value?.sortBy(sort.value)
  scrollToFirstRow()
}

// A column the configuration hides, once drawn no more, sorts nothing.
watch(drawnColumns, (drawn) => {
  if (sort.value && !drawn.some(column => column.name === sort.value!.column)) {
    sort.value = undefined
    tableRows.value?.sortBy(undefined)
  }
})

/**
 * A column's kind: the one its DuckDB type gives, unless it is configured as
 * categories. A column configured as numbers was cast at load, if its type
 * could be.
 */
function kindOf(name: string, type: string): SummaryTableColumnKind {
  return props.columns?.[name]?.kind !== 'categories' && isNumbersType(type) ? 'numbers' : 'categories'
}

/** The title column `name` is drawn and named by: the configured one, else its name. */
function titleOf(name: string) {
  return props.columns?.[name]?.title ?? name
}

/**
 * Each column's header, made once per loaded table: `UTable` renders a header
 * function as a component, so a new one each time the drawn columns change
 * would mount every column summary again.
 */
const headers = new Map<string, () => VNode>()

/**
 * Each column's summary, made when its header is first drawn and kept until
 * the table is dropped: hiding a column is presentation only, so its summary
 * keeps its filter, and draws it again when the column is shown.
 */
const summaries = new Map<string, ColumnSummary>()

type ColumnSummary
  = | { kind: 'numbers', histogram: ColumnHistogram }
    | { kind: 'categories', categories: ColumnCategories }

/** The connection of a column summary, whichever its kind. */
function connectionOf(summary: ColumnSummary) {
  return summary.kind === 'numbers' ? summary.histogram : summary.categories
}

/** The key of the summary each observed header holds. */
const observedKeys = new WeakMap<Element, string>()

/**
 * Whether each summary's header is in view, by key, as last observed: a
 * summary made anew, or drawn again, in a header out of view does not query.
 */
const headersInView = new Map<string, boolean>()

/**
 * Pauses each column summary while its header is out of view, so that a
 * filter change sends it no query; back in view, it catches up (#305). With
 * no root, the observer also counts what `UTable`'s root clips as the rows
 * scroll sideways. Where there is none to use, every summary answers.
 */
const headerObserver = typeof IntersectionObserver === 'undefined'
  ? undefined
  : new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const key = observedKeys.get(entry.target)
        if (key === undefined)
          continue
        headersInView.set(key, entry.isIntersecting)
        const summary = summaries.get(key)
        if (summary)
          connectionOf(summary).showInView(entry.isIntersecting)
      }
    })
onBeforeUnmount(() => headerObserver?.disconnect())

function summaryOf(key: string, name: string, type: string): ColumnSummary {
  const kind = kindOf(name, type)
  const made = summaries.get(key)
  if (made?.kind === kind)
    return made
  if (made) {
    // The configuration changed the column's kind: its summary is made anew,
    // and the old one goes with its filter, once this draw is done.
    const old = connectionOf(made)
    old.pause()
    void nextTick(() => old.destroy())
  }
  const summary: ColumnSummary = kind === 'numbers'
    ? { kind: 'numbers', histogram: connectColumnHistogram({ coordinator: engine.coordinator, table: tableName.value!, column: name, type, selection }) }
    : { kind: 'categories', categories: connectColumnCategories({ engine, table: tableName.value!, column: name, type, selection }) }
  summaries.set(key, summary)
  // Made anew in a header out of view, it waits for it as the old one did:
  // the header is the same element, so the observer says nothing new.
  connectionOf(summary).showInView(headersInView.get(key) ?? true)
  return summary
}

/**
 * Drop every column summary with its table, and the filters drawn on them.
 * Every one stops before any filter goes, so that a filter going sends no
 * query to the table being dropped.
 */
function dropSummaries() {
  const connections = [...summaries.values()].map(connectionOf)
  summaries.clear()
  for (const connection of connections)
    connection.pause()
  for (const connection of connections)
    connection.destroy()
}

/**
 * A function ref observing the header of the summary `key`: made once per
 * header, so that each draw of it does not observe it anew.
 */
function observeHeader(key: string) {
  let observed: Element | undefined
  return (element: unknown) => {
    const next = element instanceof Element ? element : undefined
    if (next === observed)
      return
    if (observed)
      headerObserver?.unobserve(observed)
    observed = next
    if (next) {
      observedKeys.set(next, key)
      headerObserver?.observe(next)
    }
  }
}

function headerOf(name: string, type: string) {
  const key = `${tableName.value}:${name}`
  const made = headers.get(key)
  if (made)
    return made
  const observe = observeHeader(key)
  const header = () => {
    const summary = summaryOf(key, name, type)
    return h('div', { ref: observe, class: 'flex flex-col gap-1' }, [
      h(UButton, {
        'color': 'neutral',
        'variant': 'ghost',
        'size': 'xs',
        'class': '-mx-2 self-start font-semibold',
        'trailingIcon': SORT_ICON[sortState(name)],
        'data-sort': sortState(name),
        'onClick': () => cycleSort(name),
      }, () => [
        h('span', titleOf(name)),
        // The icon is not read out: a screen reader hears the sort in words.
        sortState(name) === 'none' ? null : h('span', { class: 'sr-only' }, `, sorted ${sortState(name)}`),
      ]),
      summary.kind === 'numbers'
        ? h(SummaryTableHistogram, { key: name, histogram: summary.histogram, column: name, title: titleOf(name) })
        : h(SummaryTableCategories, { key: name, categories: summary.categories, column: name, title: titleOf(name) }),
    ])
  }
  headers.set(key, header)
  return header
}

const tableColumns = computed<TableColumn<SummaryTableRow>[]>(() => drawnColumns.value.map(({ name, type }) => ({
  id: name,
  header: headerOf(name, type),
  accessorFn: row => row[name],
  cell: ({ getValue }) => display(getValue()),
})))

const rowCount = computed(() => {
  if (total.value === undefined || rowsInTable.value === undefined)
    return undefined
  const all = `${rowsInTable.value.toLocaleString('en')} ${rowsInTable.value === 1 ? 'row' : 'rows'}`
  return total.value === rowsInTable.value ? all : `${total.value.toLocaleString('en')} of ${all}`
})

function display(value: unknown) {
  return value === null || value === undefined ? '' : String(value)
}

/** A size in bytes, in decimal units, as the ceiling is set: 10⁸ bytes is 100 MB. */
function formatBytes(size: number) {
  const units = ['B', 'kB', 'MB', 'GB', 'TB']
  let unit = 0
  while (size >= 1000 && unit < units.length - 1) {
    size /= 1000
    unit++
  }
  return `${Number(size.toFixed(1)).toLocaleString('en')} ${units[unit]}`
}

/** The size of a source: the one it gives, else the Storage object's. */
async function sizeOf(source: SummaryTableSource) {
  if (source.size !== undefined)
    return source.size
  const { data, error: infoError } = await supabase.storage.from(source.bucket).info(source.path)
  if (infoError || typeof data?.size !== 'number')
    throw infoError ?? new Error(`Cannot tell the size of ${source.path}`)
  return data.size
}

function formatOf(source: SummaryTableSource): SummaryTableFormat {
  if (source.format)
    return source.format
  const extension = source.path.split('.').pop()?.toLowerCase()
  if (extension === 'csv' || extension === 'tsv' || extension === 'parquet')
    return extension
  throw new Error(`Cannot tell the format of ${source.path}: declare it as csv, tsv or parquet`)
}

/**
 * Sign the source, load it into the page engine as `name` and connect its
 * rows, unless the source changes or the table unmounts on the way
 * (`isCurrent`).
 */
async function loadSource(name: string, { source, numbers, include, exclude }: LoadRequest, ceiling: number, isCurrent: () => boolean) {
  loadError.value = undefined
  refusal.value = undefined
  try {
    const format = formatOf(source)
    // A CSV or TSV source is downloaded whole: one above the ceiling would
    // freeze the tab, so it is refused before any byte of it is fetched.
    if (format !== 'parquet') {
      const size = await sizeOf(source)
      if (!isCurrent())
        return
      if (size > ceiling) {
        const { data, error: signError } = await supabase.storage
          .from(source.bucket)
          .createSignedUrl(source.path, SIGNED_URL_SECONDS, { download: true })
        if (signError || !data)
          throw signError ?? new Error(`Cannot read ${source.path}`)
        if (isCurrent())
          refusal.value = { size, ceiling, downloadUrl: data.signedUrl }
        return
      }
    }
    const { data, error: signError } = await supabase.storage
      .from(source.bucket)
      .createSignedUrl(source.path, SIGNED_URL_SECONDS)
    if (signError || !data)
      throw signError ?? new Error(`Cannot read ${source.path}`)
    if (!isCurrent())
      return
    // Loads and drops of one name run in turn, so a load overtaken here is
    // dropped once done.
    const loaded = await engine.load(name, { url: data.signedUrl, format, layout: source.layout, search: { include, exclude }, numbers })
    if (!isCurrent())
      return
    // Titles or types the layout gave (Galaxy's column metadata) that do not
    // fit the file were left out: the table shows the file, and the
    // developer is told the metadata are wrong (#295).
    for (const { field, given, read } of loaded.mismatches)
      log.warn({ action: 'summary_table:metadata_mismatch', tag: 'SummaryTableView', bucket: source.bucket, path: source.path, field, given, read })
    searchTarget = loaded.searchColumn ? { table: name, searchColumn: loaded.searchColumn, rowColumn: loaded.rowColumn } : undefined
    tableRows.value = connectSummaryTableRows({
      coordinator: engine.coordinator,
      table: name,
      searchColumn: loaded.searchColumn,
      rowColumn: loaded.rowColumn,
      selection,
    })
    // Set with the emit: the page is told of a drop only for a name it got.
    tableName.value = name
    emit('tableName', name)
  }
  catch (cause) {
    if (!isCurrent())
      return
    loadError.value = errorText(cause)
    log.error({ action: 'summary_table:load_failed', tag: 'SummaryTableView', bucket: source.bucket, path: source.path, error: loadError.value })
  }
}

/**
 * What a load reads: the source, the columns the configuration makes
 * numbers, and those it adds to or takes out of the searched text columns.
 */
interface LoadRequest {
  source: SummaryTableSource
  numbers: string[]
  include: string[]
  exclude: string[]
}

/** The names of the columns whose configuration says `test`, in order. */
function configured(test: (config: SummaryTableColumnConfig) => boolean) {
  return Object.entries(props.columns ?? {}).filter(([, config]) => test(config)).map(([name]) => name).sort()
}

// Watched by value: a parent that builds the source or the columns
// configuration afresh on each render does not reload the table. Each load
// is under a name of its own, dropped when what it reads or the ceiling
// changes, the reader retries, or the table unmounts.
const loadKey = computed(() => JSON.stringify({
  source: props.source,
  numbers: configured(config => config.kind === 'numbers'),
  include: configured(config => config.searchable === true),
  // Hiding is presentation only: a hidden text column is still searched, so
  // hiding or showing a column does not load the table again.
  exclude: configured(config => config.searchable === false),
} satisfies LoadRequest))
/** Bumped by the reader's retry, which loads the source again from the start. */
const attempt = ref(0)
watch([loadKey, () => props.ceiling, attempt], ([key, ceiling], _, onCleanup) => {
  let current = true
  const name = engine.newTableName()
  onCleanup(() => {
    current = false
    // The page is told first, so that its sibling plots let go of the table
    // before it is dropped.
    if (tableName.value)
      emit('tableName', undefined)
    // The rows and the column summaries first, so that dropping the search
    // sends no query to the table being dropped.
    tableRows.value?.destroy()
    dropSummaries()
    dropSearch()
    tableRows.value = undefined
    tableName.value = undefined
    headers.clear()
    headersInView.clear()
    sort.value = undefined
    // A CSV table holds its rows in the page's memory.
    engine.drop(name).catch((cause) => {
      log.warn({ action: 'summary_table:drop_failed', tag: 'SummaryTableView', table: name, error: String(cause) })
    })
  })
  void loadSource(name, JSON.parse(key) as LoadRequest, ceiling, () => current)
}, { immediate: true })

/** The part of `UTable`'s virtualizer read here. */
interface RowVirtualizer {
  getVirtualItems: () => { index: number }[]
}

/** Fetch the next page once the reader scrolls within a fifth of a page of the last fetched row. */
function onVirtualChange(virtualizer: RowVirtualizer) {
  const last = virtualizer.getVirtualItems().at(-1)?.index
  if (last !== undefined && last >= rows.value.length - ROWS_PAGE_SIZE / 5)
    tableRows.value?.loadMore()
}
</script>

<template>
  <div class="flex flex-col gap-2">
    <UAlert
      v-if="error"
      color="error"
      variant="subtle"
      icon="i-lucide-circle-alert"
      title="The table could not be loaded"
      :description="error"
      :actions="[{ label: 'Retry', icon: 'i-lucide-rotate-cw', color: 'neutral', variant: 'outline', onClick: () => { attempt++ } }]"
    />
    <UAlert
      v-else-if="refusal"
      color="warning"
      variant="subtle"
      icon="i-lucide-file-warning"
      title="This file is too large to explore in the browser"
      :description="`It is ${formatBytes(refusal.size)}, above this table's ceiling of ${formatBytes(refusal.ceiling)}. Download it to open it elsewhere.`"
      :actions="[{ label: 'Download the file', icon: 'i-lucide-download', to: refusal.downloadUrl, external: true, target: '_blank' }]"
    />
    <template v-else>
      <div class="flex items-center gap-2">
        <UInput
          v-if="searchable"
          v-model="searchInput"
          size="sm"
          icon="i-lucide-search"
          placeholder="Search"
          aria-label="Search the rows"
          :aria-describedby="searchFailure ? searchFailureId : undefined"
        />
        <p class="text-sm text-muted" aria-live="polite">
          {{ rowCount ?? 'Loading the table…' }}
        </p>
        <UButton
          v-if="filtering"
          size="xs"
          color="neutral"
          variant="outline"
          icon="i-lucide-filter-x"
          label="Clear filters"
          @click="clearFilters"
        />
      </div>
      <p v-if="searchFailureText" :id="searchFailureId" role="alert" class="text-xs text-error">
        {{ searchFailureText }}
      </p>
      <UTable
        v-if="tableRows"
        ref="rowsTable"
        :data="rows"
        :columns="tableColumns"
        :virtualize="{ onChange: onVirtualChange }"
        class="h-[60vh]"
      >
        <template v-for="slotName in cellSlots()" #[slotName]="slotProps">
          <slot :name="slotName" v-bind="slotProps" />
        </template>
      </UTable>
    </template>
  </div>
</template>
