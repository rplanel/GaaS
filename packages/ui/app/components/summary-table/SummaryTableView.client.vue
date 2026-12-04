<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { SummaryTableRow, SummaryTableRows } from '../../composables/summaryTable/summaryTableRows'
import type { SummaryTableFormat, SummaryTableSource } from '../../types/summaryTable'
import { Selection } from '@uwdata/mosaic-core'
import { log } from 'evlog/client'
import { isNumbersType } from '../../composables/summaryTable/columnHistogram'
import { errorText } from '../../composables/summaryTable/errorText'
import { connectSummaryTableRows, ROWS_PAGE_SIZE } from '../../composables/summaryTable/summaryTableRows'
import { usePageEngine } from '../../composables/usePageEngine'
import SummaryTableHistogram from './SummaryTableHistogram.vue'

/**
 * The summary table itself, in the browser only (`SummaryTable` wraps it):
 * the source is loaded into the page engine, and its rows are fetched a page
 * at a time as the reader scrolls. Each column of numbers carries a histogram
 * in its header, and brushing one filters the rows and every other histogram.
 */
const props = defineProps<{
  source: SummaryTableSource
}>()

/** How long a signed URL lives: a Parquet source is read through it for as long as the table is open. */
const SIGNED_URL_SECONDS = 60 * 60

const supabase = useSupabaseClient()
const engine = usePageEngine()
const selection = Selection.crossfilter()

/** The loaded table's name in the page engine, once its rows are connected. */
const tableName = ref<string>()
const tableRows = shallowRef<SummaryTableRows>()
const loadError = ref<string>()

const columns = computed(() => tableRows.value?.columns.value ?? [])
const rows = computed(() => tableRows.value?.rows.value ?? [])
const total = computed(() => tableRows.value?.total.value)
const rowsInTable = computed(() => tableRows.value?.rowsInTable.value)
const error = computed(() => loadError.value ?? tableRows.value?.error.value?.message)

const tableColumns = computed<TableColumn<SummaryTableRow>[]>(() => columns.value.map(({ name, type }) => ({
  id: name,
  header: () => h('div', { class: 'flex flex-col gap-1' }, [
    h('span', name),
    isNumbersType(type)
      ? h(SummaryTableHistogram, { key: name, coordinator: engine.coordinator, table: tableName.value!, column: name, type, selection })
      : null,
  ]),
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
async function loadSource(name: string, source: SummaryTableSource, isCurrent: () => boolean) {
  loadError.value = undefined
  try {
    const format = formatOf(source)
    const { data, error: signError } = await supabase.storage
      .from(source.bucket)
      .createSignedUrl(source.path, SIGNED_URL_SECONDS)
    if (signError || !data)
      throw signError ?? new Error(`Cannot read ${source.path}`)
    if (!isCurrent())
      return
    // Loads and drops of one name run in turn, so a load overtaken here is
    // dropped once done.
    await engine.load(name, { url: data.signedUrl, format })
    if (!isCurrent())
      return
    tableName.value = name
    tableRows.value = connectSummaryTableRows({
      coordinator: engine.coordinator,
      table: name,
      selection,
    })
  }
  catch (cause) {
    if (!isCurrent())
      return
    loadError.value = errorText(cause)
    log.error({ action: 'summary_table:load_failed', tag: 'SummaryTableView', bucket: source.bucket, path: source.path, error: loadError.value })
  }
}

// Watched by its fields: a parent that builds the source afresh on each render
// does not reload the table. Each source is loaded under a name of its own,
// dropped when the source changes or the table unmounts.
watch([() => props.source.bucket, () => props.source.path, () => props.source.format], ([bucket, path, format], _, onCleanup) => {
  let current = true
  const name = engine.newTableName()
  onCleanup(() => {
    current = false
    tableRows.value?.destroy()
    tableRows.value = undefined
    tableName.value = undefined
    // A CSV table holds its whole file in the page's memory.
    engine.drop(name).catch((cause) => {
      log.warn({ action: 'summary_table:drop_failed', tag: 'SummaryTableView', table: name, error: String(cause) })
    })
  })
  void loadSource(name, { bucket, path, format }, () => current)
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
    />
    <template v-else>
      <p class="text-sm text-muted" aria-live="polite">
        {{ rowCount ?? 'Loading the table…' }}
      </p>
      <UTable
        v-if="tableRows"
        :data="rows"
        :columns="tableColumns"
        :virtualize="{ onChange: onVirtualChange }"
        class="h-[60vh]"
      />
    </template>
  </div>
</template>
