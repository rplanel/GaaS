<script setup lang="ts">
import type { SummaryTableSource } from '../../types/summaryTable'

/**
 * A summary table over a tabular file (ADR 0011). It renders in the browser
 * only: server-side rendering draws the loading line and never boots DuckDB.
 */
defineProps<{
  source: SummaryTableSource
  /**
   * The largest CSV or TSV source loaded, in bytes: 100 MB by default. A
   * larger one is refused with its size and a download link.
   */
  ceiling?: number
}>()
</script>

<template>
  <ClientOnly>
    <SummaryTableView :source="source" :ceiling="ceiling" />
    <template #fallback>
      <p class="text-sm text-muted">
        Loading the table…
      </p>
    </template>
  </ClientOnly>
</template>
