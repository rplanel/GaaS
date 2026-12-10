<script setup lang="ts">
import type { Selection } from '@uwdata/mosaic-core'
import type { SummaryTableColumns, SummaryTableSource } from '../../types/summaryTable'

/**
 * A summary table over a tabular file (ADR 0011). It renders in the browser
 * only: server-side rendering draws the loading line and never boots DuckDB.
 *
 * A slot named `<column>-cell` draws that column's cells, as `UTable`'s does.
 */
defineProps<{
  source: SummaryTableSource
  /**
   * The largest CSV or TSV source loaded, in bytes: 100 MB by default. A
   * larger one is refused with its size and a download link.
   */
  ceiling?: number
  /** How each column is presented, by column name. */
  columns?: SummaryTableColumns
  /**
   * The filter state, shared with the page: the table follows the filters
   * set in it, and sets its own there. By default the table makes its own.
   */
  selection?: Selection
}>()

const emit = defineEmits<{
  /**
   * The name of the table loaded in the page engine (`usePageEngine`), once
   * it is loaded and its rows are connected, and `undefined` just before a
   * table whose name was emitted is dropped. The file is loaded again, under
   * a new name, when the source or the ceiling changes, when the columns
   * configuration makes a column numbers or stops doing so, or changes a
   * column's `searchable`, and on the reader's retry; the table is dropped
   * then and on unmount. Sibling plots query it by that name.
   */
  tableName: [name: string | undefined]
}>()
</script>

<template>
  <ClientOnly>
    <SummaryTableView :source="source" :ceiling="ceiling" :columns="columns" :selection="selection" @table-name="name => emit('tableName', name)">
      <template v-for="(_, name) in $slots" #[name]="slotProps">
        <slot :name="name" v-bind="slotProps ?? {}" />
      </template>
    </SummaryTableView>
    <template #fallback>
      <p class="text-sm text-muted">
        Loading the table…
      </p>
    </template>
  </ClientOnly>
</template>
