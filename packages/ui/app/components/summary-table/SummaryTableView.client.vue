<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { SummaryTableRow, SummaryTableRows } from '../../composables/summaryTable/summaryTableRows'
import type { SummaryTableFormat, SummaryTableSource } from '../../types/summaryTable'
import { Selection } from '@uwdata/mosaic-core'
import { log } from 'evlog/client'
import { errorText } from '../../composables/summaryTable/errorText'
import { connectSummaryTableRows, ROWS_PAGE_SIZE } from '../../composables/summaryTable/summaryTableRows'
import { usePageEngine } from '../../composables/usePageEngine'

/**
 * The summary table itself, in the browser only (`SummaryTable` wraps it):
 * the source is loaded into the page engine, and its rows are fetched a page
 * at a time as the reader scrolls.
 */
const props = defineProps<{
  source: SummaryTableSource
}>()

/** How long a signed URL lives: a Parquet source is read through it for as long as the table is open. */
const SIGNED_URL_SECONDS = 60 * 60

const supabase = useSupabaseClient()
const engine = usePageEngine()
const selection = Selection.crossfilter()
const tableName = engine.newTableName()

const tableRows = shallowRef<SummaryTableRows>()
const loadError = ref<string>()

const columns = computed(() => tableRows.value?.columns.value ?? [])
const rows = computed(() => tableRows.value?.rows.value ?? [])
const total = computed(() => tableRows.value?.total.value)
const error = computed(() => loadError.value ?? tableRows.value?.error.value?.message)

const tableColumns = computed<TableColumn<SummaryTableRow>[]>(() => columns.value.map(name => ({
  id: name,
  header: name,
  accessorFn: row => row[name],
  cell: ({ getValue }) => display(getValue()),
})))

const rowCount = computed(() => {
  if (total.value === undefined)
    return undefined
  return `${total.value.toLocaleString('en')} ${total.value === 1 ? 'row' : 'rows'}`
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
 * Sign the source, load it into the page's table and connect its rows, unless
 * the source changes or the table unmounts on the way (`isCurrent`).
 */
async function loadSource(source: SummaryTableSource, isCurrent: () => boolean) {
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
    // Loads and drops of one table run in turn, so a load overtaken here is
    // replaced by the next one, or dropped at unmount.
    await engine.load(tableName, { url: data.signedUrl, format })
    if (!isCurrent())
      return
    tableRows.value = connectSummaryTableRows({
      coordinator: engine.coordinator,
      table: tableName,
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
// does not reload the table.
watch([() => props.source.bucket, () => props.source.path, () => props.source.format], ([bucket, path, format], _, onCleanup) => {
  let current = true
  onCleanup(() => {
    current = false
    tableRows.value?.destroy()
    tableRows.value = undefined
  })
  void loadSource({ bucket, path, format }, () => current)
}, { immediate: true })

onBeforeUnmount(() => {
  // A CSV table holds its whole file in the page's memory.
  engine.drop(tableName).catch((cause) => {
    log.warn({ action: 'summary_table:drop_failed', tag: 'SummaryTableView', table: tableName, error: String(cause) })
  })
})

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
